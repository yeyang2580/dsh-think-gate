// dsh-think-gate —— 分段真思考的「思考闸门」（社区通用版 v1.2）
//
// 一句话原理：对方说一句「自主思考 N 分钟」后，插件不马上让模型收尾回答，
// 而是在接下来 N 分钟里按「每跳间隔」逐段放行模型推理（每段之间注入提示让它继续
// 往深处想、去翻可用的记忆/笔记/搜索工具找线索），攒够 N 分钟再让它正式作答。
// 跟「单纯调大 reasoning_effort」不同：多步 agent 回合允许它中途调用工具翻资料，
// 带着新线索继续想，而不是在同一个 thinking 块里原地打转。
//
// v1.2 两项关键修复：
//  1. 入队阶段（agent/inbox/spliced）即锁定计时，让第一轮 assemble 就带上【自主思考中】提示，
//     避免「第一轮看不到提示直接秒答、第二轮计时却已扣秒」。
//  2. 挂 agent/turn-stopping：模型某一跳只输出纯文本（零工具调用）想提前结束回合时，
//     只要计时未满就用 agent.steer 自动拉回继续思考，直到真满 N 分钟。
//
// 跨平台：不依赖任何写死的 /sdcard 或特定会话 ID；开关文件默认放在 ~/.dsh/think-gate.json。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX_MIN = 30;
const BJ_OFFSET = 8 * 3600e3;
const bjNow = () => new Date(Date.now() + BJ_OFFSET).toISOString().slice(0, 19).replace('T', ' ');
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

function defaultSwitchFile() {
  return process.env.THINK_GATE_SWITCH || path.join(os.homedir(), '.dsh', 'think-gate.json');
}

// 读运行期开关（不写文件、不自动创建目录）：{"on":true,"min":5,"sessions":["可选会话ID片段"]}
// on:false 或 min:0 表示暂停；文件不存在则用插件配置默认值。
function readSetting(switchFile, cfg) {
  const baseMin = Number(cfg.minutes ?? 5);
  const base = {
    on: cfg.enabled !== false && baseMin > 0,
    min: baseMin > 0 ? Math.min(MAX_MIN, baseMin) : 5,
    sessions: Array.isArray(cfg.sessions) ? cfg.sessions.map(String) : (cfg.sessions ? [String(cfg.sessions)] : []),
    switchSessionsOnly: false,
  };
  try {
    const raw = JSON.parse(fs.readFileSync(switchFile, 'utf8')) || {};
    const out = { ...base };
    if (raw.on === false) out.on = false;
    if (raw.on === true) out.on = true;
    if (raw.min !== undefined) {
      const m = Number(raw.min);
      if (m === 0) out.on = false; // min:0 明确关闭
      else if (Number.isFinite(m) && m > 0) out.min = Math.min(MAX_MIN, m);
    }
    if (Array.isArray(raw.sessions)) { out.sessions = raw.sessions.map(String); out.switchSessionsOnly = true; }
    return out;
  } catch {
    return base;
  }
}

function sessionAllowed(sid, setting) {
  if (!setting.sessions || !setting.sessions.length) return true; // 默认对所有会话生效
  return setting.sessions.some((part) => part && sid.includes(part));
}

// 中文数字解析（支持 一~三十、两），用于「自主思考三分钟/十五分钟」
function parseMinToken(tok) {
  if (!tok) return null;
  if (/^\d+$/.test(tok)) return Number(tok);
  const map = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  if (map[tok] !== undefined) return map[tok];
  if (tok.includes('十')) {
    const [a, b] = tok.split('十');
    const tens = a ? (map[a] || 0) : 1;
    const ones = b ? (map[b] || 0) : 0;
    const v = tens * 10 + ones;
    return v > 0 ? v : null;
  }
  return null;
}

function matchTriggerText(rawText) {
  const text = String(rawText || '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  if (!text) return null;
  const mt = text.match(/自主思考\s*([0-9]{1,2}|[一二两三四五六七八九十]{1,3})?\s*分钟/);
  if (!mt) return null;
  const n = parseMinToken(mt[1]);
  return { min: Number.isFinite(n) && n > 0 ? Math.min(MAX_MIN, n) : null };
}

// 只从「真人刚发的消息」里识别触发词：只看最新一条 source.kind 为 user 的消息。
// 插件注入的 user-role 消息（如 steer 续跑、关联提醒）source.kind 非 'user'，一律跳过。
function latestTrigger(messages) {
  if (!Array.isArray(messages)) return null;
  let lastReal = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'user') continue;
    if ((m?.source?.kind || 'user') !== 'user') continue;
    const text = (Array.isArray(m.content) ? m.content : [])
      .map((p) => (typeof p === 'string' ? p : (p?.text || ''))).join('');
    if (!text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()) continue;
    lastReal = { key: String(m.id || `${text.length}:${text.slice(0, 60)}`), text };
    break;
  }
  const hit = lastReal ? matchTriggerText(lastReal.text) : null;
  return { lastReal, hit: hit ? { ...lastReal, ...hit } : null };
}

export function apply(ctx, config = {}) {
  const switchFile = config.switchFile || defaultSwitchFile();
  const logFile = process.env.THINK_GATE_LOG || path.join(os.tmpdir(), 'dsh-think-gate.log');
  const stepGapMs = Math.max(5, Number(config.stepGapSeconds ?? 30)) * 1000;
  const rescueOnEarlyStop = config.rescueOnEarlyStop !== false;
  const log = (m) => {
    try { fs.appendFileSync(logFile, `[${bjNow()}] ${m}\n`); } catch {}
  };
  log(`插件已加载（社区通用版 v1.2）：开关文件 ${switchFile}`);

  // sid → { until, min, lastStepAt, rounds, key }
  const live = new Map();
  // 已触发过的消息 key（防同一条触发指令被重复投递或 pre-step 重复识别而重开计时）
  const usedKeys = new Set();
  const seenInboxIds = new Set();

  function activate(sid, hit, s, via) {
    if (usedKeys.has(hit.key)) return false;
    usedKeys.add(hit.key);
    if (usedKeys.size > 100) usedKeys.delete(usedKeys.values().next().value);
    const min = hit.min || s.min;
    live.set(sid, { until: Date.now() + min * 60 * 1000, min, lastStepAt: 0, rounds: 0, key: hit.key });
    log(`${via}：自主思考 ${min} 分钟（${sid.slice(-8)}），计时已启动`);
    return true;
  }

  // 提前触发（入队阶段，早于当轮 systemPrompt assemble）：保证第一轮提示词就带【自主思考中】
  ctx.on('session/event', (session, ev) => {
    try {
      if (ev?.type !== 'agent/inbox/spliced' || !Array.isArray(ev.data?.inserted) || !ev.data.inserted.length) return;
      const sid = String(session?.id || '');
      const s = readSetting(switchFile, config);
      if (!s.on || !sessionAllowed(sid, s)) return;
      for (const m of ev.data.inserted) {
        if (m?.role !== 'user' || (m?.source?.kind || 'user') !== 'user') continue;
        const id = String(m.id || '');
        if (id && seenInboxIds.has(id)) continue;
        if (id) {
          seenInboxIds.add(id);
          if (seenInboxIds.size > 200) seenInboxIds.delete(seenInboxIds.values().next().value);
        }
        const text = (Array.isArray(m.content) ? m.content : []).map((x) => (typeof x === 'string' ? x : (x?.text || ''))).join('');
        const mt = matchTriggerText(text);
        if (!mt) continue;
        const key = id || `${text.length}:${text.slice(0, 40)}`;
        const cur = live.get(sid);
        if (cur && cur.key === key) continue;
        activate(sid, { key, min: mt.min }, s, '提前触发（inbox 入队）');
      }
    } catch {}
  });

  ctx.on('agent/pre-step', async (payload, next) => {
    try {
      const s = readSetting(switchFile, config);
      const sid = String(payload?.agent?.session?.id || '');
      if (!s.on || !sessionAllowed(sid, s)) return next();

      const msgs = Array.isArray(payload?.messages) ? payload.messages : [];
      const { lastReal, hit } = latestTrigger(msgs) || {};
      const cur = live.get(sid);

      // 对方在思考途中又发了一句新的非触发指令（例如「算了直接回我」）→ 结束思考、去答新话
      if (cur && lastReal && cur.key !== lastReal.key) {
        live.delete(sid);
        log(`收到新消息（非触发指令），提前结束思考：${sid.slice(-8)}`);
        return next();
      }

      const freshHit = (hit && !usedKeys.has(hit.key)) ? hit : null;
      if (freshHit && (!cur || cur.key !== freshHit.key)) {
        activate(sid, freshHit, s, '触发');
      }

      const st = live.get(sid);
      if (!st) return next();
      if (Date.now() >= st.until) {
        live.delete(sid);
        log(`到点放行（共推进 ${st.rounds} 段）`);
        return next();
      }

      // 第一跳立即开始；后续跳间隔至少 stepGapMs，且绝不越过到点时刻（保证到点前不白白空等也不超时拖延）
      if (Number(payload?.step ?? 1) > 1 && st.lastStepAt > 0) {
        const gapTarget = st.lastStepAt + stepGapMs;
        const target = Math.min(Math.max(gapTarget, Date.now()), st.until);
        const need = target - Date.now();
        if (need > 0) {
          log(`第 ${st.rounds + 1} 段前等待 ${Math.round(need / 1000)} 秒`);
          await sleep(need);
        }
      }
      st.lastStepAt = Date.now();
      st.rounds += 1;
      return next();
    } catch (e) {
      log('出错，照常放行：' + String(e?.message || e).slice(0, 120));
      return next();
    }
  });

  // 防「只输出纯文本 → 零工具调用 → 宿主直接结束回合」导致几十秒提前收摊：
  // 在回合关闭边界检查计时，未满则用 agent.steer 注入一条续跑提醒把模型拉回工具循环。
  // 续跑消息 source.kind 用 'dsh-think-gate'（非 'user'），不会触发中途打断或二次触发。
  ctx.on('agent/turn-stopping', async (payload) => {
    try {
      if (!rescueOnEarlyStop) return;
      const s = readSetting(switchFile, config);
      const ag = payload?.agent;
      const sid = String(ag?.session?.id || '');
      if (!s.on || !sessionAllowed(sid, s)) return;
      const st = live.get(sid);
      if (!st) return;
      const now = Date.now();
      if (now >= st.until) return;
      const leftSec = Math.ceil((st.until - now) / 1000);
      ag.steer(Object.freeze({
        id: randomUUID(),
        role: 'user',
        content: [{
          type: 'text',
          text: `【系统提醒】（后台自动续跑，不是对方说的话）自主思考时间还没到（还剩约 ${leftSec} 秒）。刚才那一跳没有调用工具，回合差点提前结束。请继续调用你可用的记忆、笔记、搜索或文件工具继续查证、反驳自己的想法或整理笔记（每一跳尽量都带工具调用，不要只输出纯文本），等【自主思考中】提示消失后再正式回复对方。`,
        }],
        source: { kind: 'dsh-think-gate' },
      }));
      log(`拦截提前收摊（turn=${payload?.turn}）：还剩 ${leftSec} 秒，已 steer 拉回继续思考`);
    } catch (e) {
      log('turn-stopping 出错：' + String(e?.message || e).slice(0, 120));
    }
  });

  // 思考进行期间注入提示；结束（live 里没有有效状态）立刻不注入，模型自然开始正式回答
  try {
    ctx.inject(['systemPrompt'], (child) => {
      child.effect(() => child.systemPrompt.section({
        name: 'think-gate-live',
        order: 5321,
        interpolate: false,
        text: (context) => {
          const sid = String(context?.agent?.session?.id || '');
          const st = live.get(sid);
          if (!st) return '';
          const left = st.until - Date.now();
          if (left <= 0) return '';
          const sec = Math.max(1, Math.round(left / 1000));
          return `【自主思考中 · 还剩 ${sec} 秒】\n` +
            `对方刚让你先自己想一想，还没到正式回话的时候。\n` +
            `请把刚才的思路往深处再推一步：去翻你能用的记忆、笔记、搜索或文件工具找线索，或者对照已有上下文自我反驳、补充遗漏。想到值得记住的点也可以顺手写进你的笔记。\n` +
            `这一跳请务必调用工具继续查证或整理想法，不要只输出纯文本（只输出纯文本会被系统自动拉回继续思考）；等这段【自主思考中】不再出现，再正式回答对方。`;
        },
      }));
    });
  } catch (e) {
    log('提示词段注册失败：' + String(e?.message || e).slice(0, 140));
  }
}
