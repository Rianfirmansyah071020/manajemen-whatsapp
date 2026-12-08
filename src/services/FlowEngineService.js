'use strict';

const db = require('../config/db');
const MessageComposer = require('./MessageComposerService');
const WebhookService = require('./WebhookService');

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

function flattenObjectToVars(prefix, obj, target) {
  if (!obj || typeof obj !== 'object') return;
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'object' && !Array.isArray(v)) {
      flattenObjectToVars(`${prefix}_${k}`, v, target);
    } else if (!Array.isArray(v)) {
      target[`${prefix}_${k}`] = String(v);
      target[`${prefix}.${k}`] = String(v);
    }
  }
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
      body = JSON.stringify(
        httpSpec.bodyTemplate
          ? JSON.parse(
              MessageComposer.composeMessage({
                body: typeof httpSpec.bodyTemplate === 'string' ? httpSpec.bodyTemplate : JSON.stringify(httpSpec.bodyTemplate),
                variables: context,
              })
            )
          : context
      );
    }

    try {
      const res = await this.fetchImpl(resolvedUrl, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        return { ok: false, reason: `HTTP ${res.status}` };
      }
      const data = await res.json().catch(() => null);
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
      return { ok: false, reason: err.message || 'HTTP lookup gagal' };
    }
  }

  async _advanceFromStep({ sessionId, peerKey, flow, startStepId, context, session, contact, notifyName }) {
    const stepsMap = this._buildStepsMap(flow);
    let stepId = startStepId;
    let currentCtx = { ...context };
    const outgoingMessages = [];
    let handoffResult = null;
    let waitingStepId = null;

    for (let hop = 0; hop < MAX_CHAIN_HOPS && stepId; hop += 1) {
      const step = stepsMap.get(String(stepId));
      if (!step) {
        stepId = null;
        break;
      }
      const type = String(step.type || 'message').toLowerCase();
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
        const until = db.setConversationHumanHandoff(sessionId, peerKey, { minutes: mins });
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

    if (waitingStepId) {
      db.upsertChatbotState({
        session_id: sessionId,
        peer: peerKey,
        flow_id: flow.id,
        current_step_id: waitingStepId,
        context: currentCtx,
        timeout_minutes: flow.timeout_minutes,
      });
    } else {
      db.clearChatbotState(sessionId, peerKey);
    }

    return {
      handled: outgoingMessages.length > 0 || Boolean(handoffResult) || Boolean(waitingStepId),
      flowId: flow.id,
      flowName: flow.name,
      replies: outgoingMessages.filter(Boolean),
      waitingStepId,
      handoff: handoffResult,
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
