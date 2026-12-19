const db = require('../config/db');
const SessionManager = require('../services/SessionManager');
const RealtimeBus = require('../services/RealtimeBus');
const { sanitizeClientErrorMessage } = require('../utils/errorSanitizer');

function resolveSessionOr404(req, res) {
  const { sessionId } = req.params;
  const session = db.getSessionById(sessionId);
  if (!session) {
    res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    return null;
  }
  return session;
}

async function createGroup(req, res) {
  try {
    const session = resolveSessionOr404(req, res);
    if (!session) return;

    const {
      title,
      name,
      participants = [],
      description = '',
      adminsOnlySend = false,
      adminsOnlyEdit = false,
      adminsOnlyAdd = false,
      membershipApproval = false,
    } = req.body || {};

    const cleanTitle = String(title || name || '').trim();
    if (!cleanTitle) {
      return res.status(400).json({ success: false, error: 'Nama / judul grup wajib diisi' });
    }

    const result = await SessionManager.createWhatsAppGroup(session.session_id, {
      title: cleanTitle,
      participants: Array.isArray(participants)
        ? participants
        : String(participants || '')
            .split(/[\r\n,;]+/)
            .map((s) => s.trim())
            .filter(Boolean),
      description,
      adminsOnlySend: db.parseStrictBoolean(adminsOnlySend, false) === true,
      adminsOnlyEdit: db.parseStrictBoolean(adminsOnlyEdit, false) === true,
      adminsOnlyAdd: db.parseStrictBoolean(adminsOnlyAdd, false) === true,
      membershipApproval: db.parseStrictBoolean(membershipApproval, false) === true,
    });

    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'group.create',
      target: session.session_id,
      detail: `Buat grup "${cleanTitle}" (${result.group_jid || '-'})`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'contacts:changed',
      { session_id: session.session_id, kind: 'group', action: 'created', count: 1 },
      { scope: 'session', sessionId: session.session_id }
    );

    return res.status(201).json({ success: true, data: result });
  } catch (err) {
    return res.status(409).json({ success: false, error: sanitizeClientErrorMessage(err) });
  }
}

async function getGroupDetail(req, res) {
  try {
    const session = resolveSessionOr404(req, res);
    if (!session) return;
    const { groupId } = req.params;
    const detail = await SessionManager.getWhatsAppGroupDetail(session.session_id, groupId);
    return res.json({ success: true, data: detail });
  } catch (err) {
    return res.status(409).json({ success: false, error: sanitizeClientErrorMessage(err) });
  }
}

async function updateGroup(req, res) {
  try {
    const session = resolveSessionOr404(req, res);
    if (!session) return;
    const { groupId } = req.params;
    const body = req.body || {};
    const result = await SessionManager.updateWhatsAppGroup(session.session_id, groupId, {
      subject: body.subject ?? body.name,
      description: body.description,
      adminsOnlySend: body.adminsOnlySend,
      adminsOnlyEdit: body.adminsOnlyEdit,
      adminsOnlyAdd: body.adminsOnlyAdd,
      pictureBase64: body.pictureBase64,
      pictureMime: body.pictureMime,
      deletePicture: body.deletePicture === true,
    });

    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'group.update',
      target: session.session_id,
      detail: `Perbarui pengaturan grup ${groupId}`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'contacts:changed',
      { session_id: session.session_id, kind: 'group', action: 'updated', count: 1 },
      { scope: 'session', sessionId: session.session_id }
    );

    return res.json({ success: true, data: result });
  } catch (err) {
    return res.status(409).json({ success: false, error: sanitizeClientErrorMessage(err) });
  }
}

async function modifyParticipants(req, res) {
  try {
    const session = resolveSessionOr404(req, res);
    if (!session) return;
    const { groupId } = req.params;
    const action = String(req.body?.action || '').trim();
    const rawParticipants = req.body?.participants;
    const participants = Array.isArray(rawParticipants)
      ? rawParticipants
      : String(rawParticipants || '')
          .split(/[\r\n,;]+/)
          .map((s) => s.trim())
          .filter(Boolean);

    if (!['add', 'remove', 'promote', 'demote'].includes(action)) {
      return res.status(400).json({
        success: false,
        error: 'action wajib salah satu: add, remove, promote, demote',
      });
    }
    if (participants.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'participants wajib berisi minimal 1 nomor / JID',
      });
    }

    const result = await SessionManager.modifyWhatsAppGroupParticipants(session.session_id, groupId, {
      action,
      participants,
    });

    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: `group.participants.${action}`,
      target: session.session_id,
      detail: `${groupId}: ${participants.length} anggota`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'contacts:changed',
      { session_id: session.session_id, kind: 'group', action: 'updated', count: participants.length },
      { scope: 'session', sessionId: session.session_id }
    );

    return res.json({ success: true, data: result });
  } catch (err) {
    return res.status(409).json({ success: false, error: sanitizeClientErrorMessage(err) });
  }
}

async function revokeInvite(req, res) {
  try {
    const session = resolveSessionOr404(req, res);
    if (!session) return;
    const { groupId } = req.params;
    const result = await SessionManager.revokeWhatsAppGroupInvite(session.session_id, groupId);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'group.invite_revoke',
      target: session.session_id,
      detail: `Reset tautan undangan ${groupId}`,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    return res.status(409).json({ success: false, error: sanitizeClientErrorMessage(err) });
  }
}

async function listRequests(req, res) {
  try {
    const session = resolveSessionOr404(req, res);
    if (!session) return;
    const { groupId } = req.params;
    const requests = await SessionManager.getWhatsAppGroupRequests(session.session_id, groupId);
    return res.json({ success: true, data: requests });
  } catch (err) {
    return res.status(409).json({ success: false, error: sanitizeClientErrorMessage(err) });
  }
}

async function resolveRequests(req, res) {
  try {
    const session = resolveSessionOr404(req, res);
    if (!session) return;
    const { groupId } = req.params;
    const rawAction = String(req.body?.action || '').trim().toLowerCase();
    if (!['approve', 'reject'].includes(rawAction)) {
      return res.status(400).json({ success: false, error: 'action wajib bernilai approve atau reject' });
    }
    const action = rawAction;
    const requesterIds = Array.isArray(req.body?.requesterIds) ? req.body.requesterIds : [];
    const result = await SessionManager.resolveWhatsAppGroupRequests(session.session_id, groupId, {
      action,
      requesterIds,
    });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: `group.requests.${action}`,
      target: session.session_id,
      detail: `${groupId}: ${requesterIds.length || 'semua'} permintaan`,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    return res.status(409).json({ success: false, error: sanitizeClientErrorMessage(err) });
  }
}

async function leaveGroup(req, res) {
  try {
    const session = resolveSessionOr404(req, res);
    if (!session) return;
    const { groupId } = req.params;
    const result = await SessionManager.leaveWhatsAppGroup(session.session_id, groupId);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'group.leave',
      target: session.session_id,
      detail: `Keluar dari grup ${groupId}`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'contacts:changed',
      { session_id: session.session_id, kind: 'group', action: 'deleted', count: 1 },
      { scope: 'session', sessionId: session.session_id }
    );
    return res.json({ success: true, data: result });
  } catch (err) {
    return res.status(409).json({ success: false, error: sanitizeClientErrorMessage(err) });
  }
}

module.exports = {
  createGroup,
  getGroupDetail,
  updateGroup,
  modifyParticipants,
  revokeInvite,
  listRequests,
  resolveRequests,
  leaveGroup,
};
