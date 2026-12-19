'use strict';

const db = require('../config/db');
const MessageComposer = require('./MessageComposerService');
const WebhookService = require('./WebhookService');
const RealtimeBus = require('./RealtimeBus');

const ESCAPE_WORDS = new Set(['BATAL', 'CANCEL', 'RESET', 'KELUAR', 'EXIT']);
const VALID_STEP_TYPES = new Set(['message', 'question', 'menu', 'http_lookup', 'handoff']);
const MAX_CHAIN_HOPS = 6;

function validateFlowSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return { ok: false, error: 'Flow minimal harus memiliki 1 langkah' };
  }
  if (steps.length > 50) {
    return { ok: false, error: 'Maksimal 50 langkah per flow' };
  }
  const seenIds = new Set();
  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i];
    if (!s || typeof s !== 'object') {
      return { ok: false, error: `Langkah #${i + 1} harus berupa objek` };
    }
    const id = String(s.id || '').trim();
    if (!id || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
      return { ok: false, error: `ID langkah #${i + 1} wajib diisi (huruf/angka/_/-)` };
    }
    if (seenIds.has(id)) {
      return { ok: false, error: `Duplikat ID langkah "${id}"` };
    }
    seenIds.add(id);
    const type = String(s.type || 'message').trim().toLowerCase();
    if (!VALID_STEP_TYPES.has(type)) {
      return { ok: false, error: `Tipe langkah "${type}" tidak valid pada langkah "${id}"` };
    }
    if (type === 'http_lookup') {
      if (!s.http || typeof s.http !== 'object' || !String(s.http.urlTemplate || s.http.url || '').trim()) {
        return { ok: false, error: `Langkah http_lookup "${id}" wajib memiliki http.urlTemplate` };
      }
    }
  }
  for (const s of steps) {
    const id = String(s.id || '').trim();
    if (s.next && !seenIds.has(String(s.next).trim())) {
      return { ok: false, error: `Target langkah next "${s.next}" pada langkah "${id}" tidak ditemukan` };
    }
    if (s.errorNext && !seenIds.has(String(s.errorNext).trim())) {
      return { ok: false, error: `Target langkah errorNext "${s.errorNext}" pada langkah "${id}" tidak ditemukan` };
    }
    if (Array.isArray(s.branches)) {
      for (const br of s.branches) {
        if (br?.next && !seenIds.has(String(br.next).trim())) {
          return { ok: false, error: `Target cabang "${br.next}" pada langkah "${id}" tidak ditemukan` };
        }
      }
    }
  }
  return { ok: true };
}

function doesFlowTriggerMatch(flow, text) {
  const cleanText = String(text || '').trim();
  if (!cleanText || !flow) return false;
  const kw = String(flow.trigger_keyword || '').trim();
  if (flow.trigger_type === 'regex') {
    if (!kw) return false;
    const chk = MessageComposer.validateSafeRegexPattern(kw);
    return Boolean(chk.ok && chk.regex && chk.regex.test(cleanText));
  }
  if (flow.trigger_type === 'fallback') {
    return false;
  }
  if (!kw) return false;
  const parts = kw
    .split(/[,;|\r\n]+/)
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const lower = cleanText.toLowerCase();
  return parts.some((p) => lower === p || lower.startsWith(`${p} `) || lower.includes(p));
}

function interpolateUrlTemplate(template, context) {
  return String(template || '').replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, key) => {
    const val = context[key] ?? '';
    return encodeURIComponent(String(val));
  });
}

function flattenObjectToVars(prefix, obj, target, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 4) return;
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined) continue;
    if (Array.isArray(v)) {
      const scalarPreview = v
        .slice(0, 10)
        .map((item) => (item && typeof item === 'object' ? JSON.stringify(item) : String(item)))
        .join(', ');
      target[`${prefix}_${k}`] = scalarPreview;
      target[`${prefix}.${k}`] = scalarPreview;
      target[`${prefix}_${k}_count`] = String(v.length);
      v.slice(0, 5).forEach((item, idx) => {
        if (item && typeof item === 'object') {
          flattenObjectToVars(`${prefix}_${k}_${idx}`, item, target, depth + 1);
        } else {
          target[`${prefix}_${k}_${idx}`] = String(item);
        }
      });
    } else if (typeof v === 'object') {
      flattenObjectToVars(`${prefix}_${k}`, v, target, depth + 1);
    } else {
      target[`${prefix}_${k}`] = String(v);
      target[`${prefix}.${k}`] = String(v);
    }
  }
}

function interpolateJsonTemplateValue(val, context) {
  if (typeof val === 'string') {
    return MessageComposer.composeMessage({ body: val, variables: context });
  }
  if (Array.isArray(val)) {
    return val.map((item) => interpolateJsonTemplateValue(item, context));
  }
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = interpolateJsonTemplateValue(v, context);
    }
    return out;
  }
  return val;
}

function resolveBranchStep(step, userInput) {
  const branches = Array.isArray(step.branches) ? step.branches : [];
  const lower = String(userInput || '').trim().toLowerCase();
  for (const br of branches) {
    if (!br || !br.next) continue;
    if (br.match !== undefined && String(br.match).trim().toLowerCase() === lower) {
      return String(br.next);
    }
    if (br.equals !== undefined && String(br.equals).trim().toLowerCase() === lower) {
      return String(br.next);
    }
    if (Array.isArray(br.keywords) && br.keywords.some((k) => lower.includes(String(k || '').trim().toLowerCase()))) {
      return String(br.next);
    }
    if (br.contains && lower.includes(String(br.contains).trim().toLowerCase())) {
      return String(br.next);
    }
    if (br.regex) {
      const chk = MessageComposer.validateSafeRegexPattern(String(br.regex));
      if (chk.ok && chk.regex && chk.regex.test(String(userInput || ''))) {
        return String(br.next);
      }
    }
  }
  return step.next ? String(step.next) : null;
}

class FlowEngineService {
  constructor() {
    this.fetchImpl = globalThis.fetch;
  }

  _buildStepsMap(flow) {
    const map = new Map();
    for (const s of flow?.steps || []) {
      if (s?.id) map.set(String(s.id), s);
    }
    return map;
  }

  async _executeHttpLookup(step, context) {
    const httpSpec = step.http || {};
    const template = String(httpSpec.urlTemplate || httpSpec.url || '').trim();
    const resolvedUrl = interpolateUrlTemplate(template, context);
    const urlCheck = await WebhookService.validateResolvedUrl(resolvedUrl);
    if (!urlCheck.ok) {
      return { ok: false, reason: `SSRF blocked (${urlCheck.reason})` };
    }

    const method = String(httpSpec.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
    const timeoutMs = Math.min(Math.max(Number(httpSpec.timeoutMs) || 6000, 1000), 15000);
    const headers = {
      Accept: 'application/json',
      ...(httpSpec.headers && typeof httpSpec.headers === 'object' ? httpSpec.headers : {}),
    };
    let body;
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
      try {
        if (httpSpec.bodyTemplate && typeof httpSpec.bodyTemplate === 'object') {
          body = JSON.stringify(interpolateJsonTemplateValue(httpSpec.bodyTemplate, context));
        } else if (typeof httpSpec.bodyTemplate === 'string' && httpSpec.bodyTemplate.trim()) {
          const parsedBase = JSON.parse(httpSpec.bodyTemplate);
          body = JSON.stringify(interpolateJsonTemplateValue(parsedBase, context));
        } else {
          body = JSON.stringify(context);
        }
      } catch (err) {
        return { ok: false, reason: `Template body JSON tidak valid: ${err.message}` };
      }
    }

    const maxBytes = 2 * 1024 * 1024;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      const usePinnedHttp =
        this.fetchImpl === globalThis.fetch && typeof WebhookService._performHttpRequest === 'function';
      const res = usePinnedHttp
        ? await WebhookService._performHttpRequest(
            resolvedUrl,
            {
              method,
              redirect: 'manual',
              headers,
              body,
              signal: controller.signal,
              maxBytes,
              truncateOnLimit: false,
            },
            urlCheck.resolvedRecord || null
          )
        : await this.fetchImpl(resolvedUrl, {
            method,
            redirect: 'manual',
            headers,
            body,
            signal: controller.signal,
          });
      if (res.status >= 300 && res.status < 400) {
        return { ok: false, reason: `Redirect HTTP ${res.status} ditolak demi keamanan SSRF` };
      }
      if (!res.ok) {
        return { ok: false, reason: `HTTP ${res.status}` };
      }
      const rawText = typeof res.text === 'function' ? await res.text() : JSON.stringify(await res.json());
      if (Buffer.byteLength(rawText || '', 'utf8') > maxBytes) {
        return { ok: false, reason: 'Ukuran respons API melebihi batas 2 MB' };
      }
      let data = null;
      try {
        data = JSON.parse(rawText);
      } catch {
        data = null;
      }
      if (data === null) {
        return { ok: false, reason: 'Respon JSON API tidak valid' };
      }
      const resultVar = String(httpSpec.resultVar || 'lookup').trim() || 'lookup';
      const nextContext = { ...context, [resultVar]: data };
      flattenObjectToVars(resultVar, data, nextContext);
      if (data?.data && typeof data.data === 'object') {
        flattenObjectToVars(resultVar, data.data, nextContext);
      }
      return { ok: true, context: nextContext };
    } catch (err) {
      return { ok: false, reason: err.name === 'AbortError' ? `Timeout setelah ${timeoutMs}ms` : err.message || 'HTTP lookup gagal' };
    } finally {
      clearTimeout(timer);
    }
  }

  async _advanceFromStep({ sessionId, peerKey, flow, startStepId, context, session, contact, notifyName, dryRun = false }) {
    const stepsMap = this._buildStepsMap(flow);
    let stepId = startStepId;
    let currentCtx = { ...context };
    const outgoingMessages = [];
    const trace = [];
    let handoffResult = null;
    let waitingStepId = null;

    for (let hop = 0; hop < MAX_CHAIN_HOPS && stepId; hop += 1) {
      const step = stepsMap.get(String(stepId));
      if (!step) {
        stepId = null;
        break;
      }
      const type = String(step.type || 'message').toLowerCase();
      trace.push({ stepId: String(step.id), type, label: step.label || step.id });
      const renderVars = {
        nama: contact?.name || notifyName || '',
        nomor: peerKey,
        ...(contact?.custom_fields || {}),
        ...currentCtx,
      };

      if (type === 'http_lookup') {
        const lookupRes = await this._executeHttpLookup(step, renderVars);
        if (lookupRes.ok) {
          currentCtx = { ...currentCtx, ...lookupRes.context };
          stepId = step.next ? String(step.next) : null;
        } else {
          currentCtx.lookup_error = lookupRes.reason;
          stepId = step.errorNext ? String(step.errorNext) : null;
          if (!stepId && step.errorPrompt) {
            outgoingMessages.push(
              MessageComposer.composeMessage({
                body: step.errorPrompt,
                variables: { ...renderVars, lookup_error: lookupRes.reason },
                session,
              })
            );
          }
        }
        continue;
      }

      if (type === 'handoff') {
        const defaultMins = Number(db.getGatewaySetting('human_handoff_minutes', '60')) || 60;
        const mins = Math.max(1, Number(step.handoffMinutes || defaultMins));
        let until = null;
        if (dryRun) {
          until = new Date(Date.now() + mins * 60_000).toISOString().slice(0, 19).replace('T', ' ');
        } else {
          const handoffMeta = db.setConversationHumanHandoff(sessionId, peerKey, { active: true, minutes: mins });
          until = handoffMeta?.human_handled_until || null;
        }
        if (step.prompt) {
          outgoingMessages.push(
            MessageComposer.composeMessage({
              body: step.prompt,
              variables: renderVars,
              session,
            })
          );
        }
        handoffResult = { humanHandledUntil: until, minutes: mins };
        stepId = null;
        break;
      }

      if (step.prompt) {
        outgoingMessages.push(
          MessageComposer.composeMessage({
            body: step.prompt,
            variables: renderVars,
            session,
          })
        );
      }

      if (type === 'question' || type === 'menu') {
        waitingStepId = String(step.id);
        break;
      }

      stepId = step.next ? String(step.next) : null;
    }

    if (!dryRun) {
      if (waitingStepId) {
        db.upsertChatbotState({
          session_id: sessionId,
          peer: peerKey,
          flow_id: flow.id,
          current_step_id: waitingStepId,
          context: currentCtx,
          timeout_minutes: flow.timeout_minutes,
        });
        RealtimeBus.emitRealtime(
          'flow:session_updated',
          {
            session_id: sessionId,
            flow_id: flow.id || null,
            action: 'state_updated',
            peer: peerKey,
            current_step_id: waitingStepId,
          },
          { scope: 'session', sessionId }
        );
      } else {
        db.clearChatbotState(sessionId, peerKey);
        RealtimeBus.emitRealtime(
          'flow:session_updated',
          {
            session_id: sessionId,
            flow_id: flow.id || null,
            action: 'completed',
            peer: peerKey,
            current_step_id: null,
          },
          { scope: 'session', sessionId }
        );
      }
    }

    return {
      handled: outgoingMessages.length > 0 || Boolean(handoffResult) || Boolean(waitingStepId),
      flowId: flow.id || null,
      flowName: flow.name || 'Simulasi Flow',
      replies: outgoingMessages.filter(Boolean),
      waitingStepId,
      handoff: handoffResult,
      ...(dryRun ? { context: currentCtx, trace } : {}),
    };
  }

  async simulateFlow({
    flow,
    session = null,
    message = '',
    currentStepId = null,
    context = {},
    notifyName = 'Simulasi User',
  } = {}) {
    if (!flow || !Array.isArray(flow.steps) || flow.steps.length === 0) {
      return { handled: false, replies: [], waitingStepId: null, context: { ...(context || {}) }, trace: [] };
    }
    const text = String(message || '').trim();
    const peerKey = '6281234567890';
    const sessionId = session?.session_id || flow.session_id || 'simulasi';

    if (currentStepId) {
      if (ESCAPE_WORDS.has(text.toUpperCase())) {
        return {
          handled: true,
          flowId: flow.id || null,
          flowName: flow.name || 'Simulasi Flow',
          replies: ['Sesi menu interaktif dibatalkan. Silakan kirim pesan kapan saja untuk memulai lagi.'],
          waitingStepId: null,
          cancelled: true,
          context: { ...(context || {}) },
          trace: [{ stepId: String(currentStepId), type: 'cancelled', label: 'BATAL' }],
        };
      }
      const stepsMap = this._buildStepsMap(flow);
      const currentStep = stepsMap.get(String(currentStepId));
      if (!currentStep) {
        return { handled: false, replies: [], waitingStepId: null, context: { ...(context || {}) }, trace: [] };
      }
      const type = String(currentStep.type || 'question').toLowerCase();
      const nextCtx = { ...(context || {}), input: text };
      if (currentStep.variable) {
        nextCtx[String(currentStep.variable)] = text;
      }
      let nextStepId = null;
      if (type === 'menu') {
        const matchedNext = resolveBranchStep(currentStep, text);
        if (
          !matchedNext ||
          (matchedNext === currentStep.next &&
            Array.isArray(currentStep.branches) &&
            currentStep.branches.length > 0 &&
            !currentStep.next)
        ) {
          const invalidMsg =
            currentStep.invalidPrompt || 'Pilihan tidak dikenali. Balas angka/pilihan yang tersedia atau ketik BATAL.';
          return {
            handled: true,
            flowId: flow.id || null,
            flowName: flow.name || 'Simulasi Flow',
            replies: [invalidMsg],
            waitingStepId: String(currentStep.id),
            context: nextCtx,
            trace: [{ stepId: String(currentStep.id), type: 'invalid_choice', label: currentStep.label || currentStep.id }],
          };
        }
        nextStepId = matchedNext;
      } else {
        nextStepId = resolveBranchStep(currentStep, text);
      }

      return this._advanceFromStep({
        sessionId,
        peerKey,
        flow,
        startStepId: nextStepId,
        context: nextCtx,
        session,
        notifyName,
        dryRun: true,
      });
    }

    const triggerMatched = doesFlowTriggerMatch(flow, text);
    const firstStep = flow.steps[0];
    const simResult = await this._advanceFromStep({
      sessionId,
      peerKey,
      flow,
      startStepId: firstStep.id,
      context: { ...(context || {}), input: text },
      session,
      notifyName,
      dryRun: true,
    });
    return {
      ...simResult,
      triggerMatched,
    };
  }

  async processInboundMessage({
    sessionId,
    fromJid,
    resolvedPhone = '',
    isGroup = false,
    body = '',
    notifyName = null,
  } = {}) {
    if (!sessionId || isGroup || (typeof db.isDbOpen === 'function' && !db.isDbOpen())) {
      return { handled: false };
    }
    const text = String(body || '').trim();
    if (!text) return { handled: false };

    const isLid = String(fromJid || '').endsWith('@lid');
    const peerKey = resolvedPhone || (!isLid ? String(fromJid || '').split('@')[0] : String(fromJid || ''));
    if (!peerKey) return { handled: false };

    const session = db.getSessionById(sessionId);
    const contact = resolvedPhone ? db.getSessionContactByPhone(sessionId, resolvedPhone) : null;
    const activeState = db.getChatbotState(sessionId, peerKey);

    if (activeState) {
      if (ESCAPE_WORDS.has(text.toUpperCase())) {
        db.clearChatbotState(sessionId, peerKey);
        RealtimeBus.emitRealtime(
          'flow:session_updated',
          {
            session_id: sessionId,
            flow_id: activeState.flow_id || null,
            action: 'state_cleared',
            peer: peerKey,
            current_step_id: null,
          },
          { scope: 'session', sessionId }
        );
        return {
          handled: true,
          flowId: activeState.flow_id,
          replies: ['Sesi menu interaktif dibatalkan. Silakan kirim pesan kapan saja untuk memulai lagi.'],
          cancelled: true,
        };
      }

      const flow = db.getChatbotFlowById(activeState.flow_id);
      if (!flow || !flow.is_active) {
        db.clearChatbotState(sessionId, peerKey);
      } else {
        const stepsMap = this._buildStepsMap(flow);
        const currentStep = stepsMap.get(String(activeState.current_step_id));
        if (!currentStep) {
          db.clearChatbotState(sessionId, peerKey);
        } else {
          const type = String(currentStep.type || 'question').toLowerCase();
          const nextCtx = { ...(activeState.context || {}), input: text };
          if (currentStep.variable) {
            nextCtx[String(currentStep.variable)] = text;
          }

          let nextStepId = null;
          if (type === 'menu') {
            const matchedNext = resolveBranchStep(currentStep, text);
            if (!matchedNext || (matchedNext === currentStep.next && Array.isArray(currentStep.branches) && currentStep.branches.length > 0 && !currentStep.next)) {
              const invalidMsg = currentStep.invalidPrompt || 'Pilihan tidak dikenali. Balas angka/pilihan yang tersedia atau ketik BATAL.';
              return {
                handled: true,
                flowId: flow.id,
                flowName: flow.name,
                replies: [invalidMsg],
                waitingStepId: currentStep.id,
              };
            }
            nextStepId = matchedNext;
          } else {
            nextStepId = resolveBranchStep(currentStep, text);
          }

          return this._advanceFromStep({
            sessionId,
            peerKey,
            flow,
            startStepId: nextStepId,
            context: nextCtx,
            session,
            contact,
            notifyName,
          });
        }
      }
    }

    const activeFlows = db.listActiveChatbotFlows(sessionId);
    if (!activeFlows || activeFlows.length === 0) {
      return { handled: false };
    }

    let matchedFlow = activeFlows.find((f) => f.trigger_type !== 'fallback' && doesFlowTriggerMatch(f, text));
    if (!matchedFlow) {
      matchedFlow = activeFlows.find((f) => f.trigger_type === 'fallback');
    }
    if (!matchedFlow || !Array.isArray(matchedFlow.steps) || matchedFlow.steps.length === 0) {
      return { handled: false };
    }

    db.incrementChatbotFlowHitCount(matchedFlow.id);
    RealtimeBus.emitRealtime(
      'automation:changed',
      {
        type: 'flow',
        action: 'hit',
        id: matchedFlow.id,
        session_id: sessionId,
      },
      { scope: 'session', sessionId }
    );
    const firstStep = matchedFlow.steps[0];
    return this._advanceFromStep({
      sessionId,
      peerKey,
      flow: matchedFlow,
      startStepId: firstStep.id,
      context: { input: text },
      session,
      contact,
      notifyName,
    });
  }
}

const flowEngineService = new FlowEngineService();
flowEngineService.FlowEngineService = FlowEngineService;
flowEngineService.validateFlowSteps = validateFlowSteps;

module.exports = flowEngineService;
