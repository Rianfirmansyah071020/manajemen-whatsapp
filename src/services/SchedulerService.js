const crypto = require('crypto');
const db = require('../config/db');
const SessionManager = require('./SessionManager');
const QueueService = require('./QueueService');
const MessageComposer = require('./MessageComposerService');
const WebhookService = require('./WebhookService');
const BackupService = require('./BackupService');
const { normalizePhoneDigits } = require('./SessionManager');
const mediaStore = require('../utils/mediaStore');
const { formatRichContentSummary } = require('../utils/richPayload');
const RealtimeBus = require('./RealtimeBus');
const { appendFileLog } = require('../utils/logger');

function emitCampaignUpdate(campaignOrId, extra = {}) {
  try {
    const camp =
      campaignOrId && typeof campaignOrId === 'object'
        ? campaignOrId
        : typeof db.getScheduledCampaignById === 'function'
          ? db.getScheduledCampaignById(campaignOrId)
          : null;
    if (!camp) return;
    const payload = RealtimeBus.buildSafeCampaignPayload(camp, extra);
    RealtimeBus.emitRealtime('campaign:updated', payload, {
      scope: 'session',
      sessionId: camp.session_id,
    });
  } catch {}
}

function emitScheduleUpdate(scheduleOrId, extra = {}) {
  try {
    const sched =
      scheduleOrId && typeof scheduleOrId === 'object'
        ? scheduleOrId
        : typeof db.getScheduledMessageById === 'function'
          ? db.getScheduledMessageById(scheduleOrId)
          : null;
    if (!sched) return;
    const payload = RealtimeBus.buildSafeSchedulePayload(sched, extra);
    RealtimeBus.emitRealtime('schedule:updated', payload, {
      scope: 'session',
      sessionId: sched.session_id,
    });
  } catch {}
}

const GRACE_WINDOW_MS = 15 * 60 * 1000;

function nowSqliteUtc() {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

function parseSqliteUtcMs(str) {
  if (!str) return null;
  const raw = String(str).trim();
  const normalized = raw.endsWith('Z')
    ? raw
    : raw.includes('T')
      ? `${raw}Z`
      : `${raw.replace(' ', 'T')}Z`;
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
}

function getNextWibResetUtcSql() {
  const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
  const wibNow = new Date(Date.now() + WIB_OFFSET_MS);
  const nextResetWibMs = Date.UTC(
    wibNow.getUTCFullYear(),
    wibNow.getUTCMonth(),
    wibNow.getUTCDate() + 1,
    0,
    5,
    0
  );
  return new Date(nextResetWibMs - WIB_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
}

class SchedulerService {
  constructor() {
    this.timer = null;
    this.running = false;
    this.shuttingDown = false;
    this.lastPruneAt = 0;
  }

  _resolveCampaignTargets(campaign) {
    const mapContactRow = (c) => ({
      phone_number: c.phone_number,
      name: c.name || '',
      notes: c.notes || '',
      variables: {
        nama: c.name || '',
        nomor: c.phone_number,
        keterangan: c.notes || '',
        ...(c.custom_fields || {}),
      },
    });

    if (campaign.target_mode === 'tag') {
      return db
        .getActiveContactsForCampaign(campaign.session_id, { tagId: campaign.tag_id })
        .map(mapContactRow);
    }

    if (campaign.target_mode === 'contacts') {
      const contactIds = [];
      const candidateDigitStrings = [];
      const directGroupOrPhoneTargets = [];
      for (const rawEntry of campaign.static_targets || []) {
        if (typeof rawEntry === 'number') {
          if (rawEntry > 0 && Number.isInteger(rawEntry)) contactIds.push(rawEntry);
        } else if (typeof rawEntry === 'string' && /^\d+$/.test(rawEntry.trim())) {
          const trimmed = rawEntry.trim();
          const num = Number(trimmed);
          if (trimmed.length >= 8) {
            // Unmatched numeric phone strings (e.g. "08123456789") could collide with IDs if only treated as contact IDs.
            if (num > 0 && num <= 100000000) contactIds.push(num);
            candidateDigitStrings.push(trimmed);
          } else if (num > 0) {
            contactIds.push(num);
          }
        } else {
          directGroupOrPhoneTargets.push(rawEntry);
        }
      }

      const targets = [];
      const seen = new Set();
      const matchedIdSet = new Set();
      if (contactIds.length > 0) {
        for (const c of db.getActiveContactsForCampaign(campaign.session_id, { contactIds })) {
          matchedIdSet.add(Number(c.id));
          if (seen.has(c.phone_number)) continue;
          seen.add(c.phone_number);
          targets.push(mapContactRow(c));
        }
      }
      const existingIdSet = new Set();
      const idsToLookup = Array.from(
        new Set(
          candidateDigitStrings
            .map((s) => Number(s))
            .filter((n) => Number.isInteger(n) && n > 0 && n <= 100000000 && !matchedIdSet.has(n))
        )
      );
      if (idsToLookup.length > 0 && typeof db.getDb === 'function') {
        const conn = db.getDb();
        for (let i = 0; i < idsToLookup.length; i += 200) {
          const chunk = idsToLookup.slice(i, i + 200);
          const ph = chunk.map(() => '?').join(', ');
          conn
            .prepare(`SELECT id FROM session_contacts WHERE session_id = ? AND id IN (${ph})`)
            .all(campaign.session_id, ...chunk)
            .forEach((r) => existingIdSet.add(Number(r.id)));
        }
      }
      for (const trimmed of candidateDigitStrings) {
        const num = Number(trimmed);
        if (matchedIdSet.has(num)) continue;
        // Skip only if a stored contact with that exact ID exists (even if opted-out).
        if (Number.isInteger(num) && existingIdSet.has(num)) {
          continue;
        }
        directGroupOrPhoneTargets.push(trimmed);
      }

      const directPhoneCandidates = directGroupOrPhoneTargets
        .map((item) =>
          typeof item === 'string'
            ? item.trim()
            : String(item?.to || item?.phone_number || item?.id || '').trim()
        )
        .filter((t) => t && !t.includes('@'))
        .map((t) => normalizePhoneDigits(t))
        .filter((d) => d.length >= 8);
      const existingDirectMap = db.getSessionContactsMapByPhones(
        campaign.session_id,
        directPhoneCandidates
      );
      const blockedDirectSet =
        typeof db.getBlockedPhonesSet === 'function'
          ? db.getBlockedPhonesSet(campaign.session_id, directPhoneCandidates)
          : new Set();

      const groupMap = new Map(
        db.listSessionGroups(campaign.session_id).map((g) => [g.id, g])
      );
      for (const rawItem of directGroupOrPhoneTargets) {
        const rawTarget =
          typeof rawItem === 'string'
            ? rawItem.trim()
            : String(rawItem?.to || rawItem?.phone_number || rawItem?.id || '').trim();
        if (!rawTarget) continue;

        const isJid = rawTarget.includes('@');
        const normalizedTarget = isJid ? rawTarget : normalizePhoneDigits(rawTarget);
        if (!normalizedTarget || (!isJid && normalizedTarget.length < 8)) continue;
        if (seen.has(normalizedTarget)) continue;

        const isPersonalJid = isJid && (rawTarget.endsWith('@c.us') || rawTarget.endsWith('@s.whatsapp.net'));
        const lookupDigits = isPersonalJid ? normalizePhoneDigits(rawTarget.split('@')[0]) : !isJid ? normalizedTarget : '';
        const existing = lookupDigits ? existingDirectMap.get(lookupDigits) || null : null;
        if (existing?.is_opted_out || (lookupDigits && blockedDirectSet.has(lookupDigits))) continue;

        seen.add(normalizedTarget);
        const syncedGroup = normalizedTarget.endsWith('@g.us') ? groupMap.get(normalizedTarget) : null;
        const label =
          (typeof rawItem === 'object' && (rawItem.nama || rawItem.name)) ||
          existing?.name ||
          syncedGroup?.name ||
          (normalizedTarget.endsWith('@g.us') ? 'Grup WhatsApp' : '');
        const notesText = syncedGroup
          ? `Grup (${syncedGroup.participantCount || 0} anggota)`
          : existing?.notes || '';
        targets.push({
          phone_number: normalizedTarget,
          name: label,
          notes: notesText,
          variables: {
            ...(existing?.custom_fields || {}),
            nama: label,
            nomor: normalizedTarget,
            keterangan: notesText || (normalizedTarget.endsWith('@g.us') ? 'Grup WhatsApp' : ''),
          },
        });
      }
      return targets;
    }

    // Mode 'csv': batch-fetch stored contacts once to avoid N+1 SQLite reads.
    const candidatePhones = [];
    for (const rawItem of campaign.static_targets || []) {
      const rawPhone =
        typeof rawItem === 'string'
          ? rawItem
          : rawItem.phone_number || rawItem.to || rawItem.nomor || rawItem.phone || '';
      const trimmedRaw = String(rawPhone || '').trim();
      const isPersonalJid = trimmedRaw.endsWith('@c.us') || trimmedRaw.endsWith('@s.whatsapp.net');
      if (trimmedRaw && (!trimmedRaw.includes('@') || isPersonalJid)) {
        const bare = isPersonalJid ? trimmedRaw.split('@')[0] : trimmedRaw;
        const digits = normalizePhoneDigits(bare);
        if (digits.length >= 8) candidatePhones.push(digits);
      }
    }
    const existingContactsMap = db.getSessionContactsMapByPhones(campaign.session_id, candidatePhones);
    const blockedCsvSet =
      typeof db.getBlockedPhonesSet === 'function'
        ? db.getBlockedPhonesSet(campaign.session_id, candidatePhones)
        : new Set();

    const targets = [];
    const seenCsv = new Set();
    for (const rawItem of campaign.static_targets || []) {
      const rawPhone =
        typeof rawItem === 'string'
          ? rawItem
          : rawItem.phone_number || rawItem.to || rawItem.nomor || rawItem.phone || '';
      const trimmedRaw = String(rawPhone || '').trim();
      const digits = trimmedRaw.includes('@') ? trimmedRaw : normalizePhoneDigits(trimmedRaw);
      if (!digits || digits.length < 8 || seenCsv.has(digits)) continue;

      const isPersonalJid = digits.endsWith('@c.us') || digits.endsWith('@s.whatsapp.net');
      const lookupDigits = isPersonalJid ? normalizePhoneDigits(digits.split('@')[0]) : !digits.includes('@') ? digits : '';
      const existing = lookupDigits ? existingContactsMap.get(lookupDigits) || null : null;
      if (existing?.is_opted_out || (lookupDigits && blockedCsvSet.has(lookupDigits))) continue;

      seenCsv.add(digits);
      const rowVars = typeof rawItem === 'object' && rawItem ? { ...rawItem } : {};
      const nameVal = rowVars.nama || rowVars.name || existing?.name || '';
      targets.push({
        phone_number: digits,
        name: nameVal,
        notes: rowVars.keterangan || rowVars.notes || existing?.notes || '',
        variables: {
          ...(existing?.custom_fields || {}),
          ...rowVars,
          ...(rowVars.custom_fields || {}),
          ...(rowVars.variables || {}),
          nama: nameVal,
          nomor: digits,
          keterangan: rowVars.keterangan || rowVars.notes || existing?.notes || '',
        },
      });
    }
    return targets;
  }

  async processDueCampaigns() {
    const dueList = db.getDueScheduledCampaigns();
    let campaignsProcessed = 0;

    const quietEnabled = db.getGatewaySetting('quiet_hours_enabled', 'false') === 'true';
    const quietStart = db.getGatewaySetting('quiet_hours_start', '21:00');
    const quietEnd = db.getGatewaySetting('quiet_hours_end', '07:00');
    const inQuietHours = quietEnabled && MessageComposer.isWithinQuietHours(quietStart, quietEnd);

    for (const campaign of dueList) {
      if (this.shuttingDown) break;
      const session = db.getSessionById(campaign.session_id);
      if (!session) {
        db.updateScheduledCampaign(campaign.id, {
          status: 'failed',
          error_message: 'Sesi tidak ditemukan',
        });
        continue;
      }

      const respectQuiet =
        session.quiet_hours_respect_override !== null && session.quiet_hours_respect_override !== undefined
          ? Boolean(session.quiet_hours_respect_override)
          : Boolean(campaign.quiet_hours_respect);
      if (inQuietHours && respectQuiet) {
        if (campaign.first_due_at) {
          db.updateScheduledCampaign(campaign.id, { first_due_at: null });
        }
        continue;
      }

      const runtime = SessionManager.getState(campaign.session_id);
      const status = runtime.status || session.status;
      if (!['connected', 'connecting', 'authenticated'].includes(status)) {
        if (status === 'hibernated') {
          SessionManager.wakeSessionIfHibernated(campaign.session_id).catch(() => {});
          continue;
        }
        if (['logged_out', 'auth_failed', 'qr_timeout'].includes(status)) {
          const failedCamp = db.updateScheduledCampaign(campaign.id, {
            status: 'failed',
            error_message: `Sesi perlu ditautkan ulang (status: ${status})`,
          });
          emitCampaignUpdate(failedCamp || campaign.id, { action: 'failed' });
          continue;
        }
        if (SessionManager.isRestoring) {
          continue;
        }

        const firstDue = campaign.first_due_at || nowSqliteUtc();
        if (!campaign.first_due_at) {
          db.updateScheduledCampaign(campaign.id, { first_due_at: firstDue });
        }
        const firstDueMs = parseSqliteUtcMs(firstDue) || Date.now();
        if (Date.now() - firstDueMs > GRACE_WINDOW_MS) {
          const expiredCamp = db.updateScheduledCampaign(campaign.id, {
            status: 'failed',
            error_message: `Sesi tidak tersambung melewati masa tunggu (${status})`,
          });
          emitCampaignUpdate(expiredCamp || campaign.id, { action: 'failed' });
        }
        continue;
      }

      const isResumedPartialOrRecovered =
        Boolean(campaign.active_batch_id) ||
        ((campaign.dispatched_count || 0) > 0 && /sebagian|dipulihkan/i.test(campaign.error_message || ''));

      let allTargets = this._resolveCampaignTargets(campaign);
      let remainingTargets = allTargets;
      if (isResumedPartialOrRecovered && typeof db.getLatestCompletedTargetsForCampaign === 'function') {
        const sinceUtc = campaign.recurrence !== 'once' ? campaign.last_run_at || null : null;
        const alreadySent = db.getLatestCompletedTargetsForCampaign(
          campaign.id,
          sinceUtc,
          campaign.active_batch_id || null
        );
        if (alreadySent.size > 0) {
          remainingTargets = allTargets.filter((t) => !alreadySent.has(t.phone_number));
        }
      }

      const isContinuingBatch = Boolean(campaign.active_batch_id);
      const batchId = campaign.active_batch_id || crypto.randomUUID();
      const anchorAt = campaign.recurrence_anchor_at || campaign.next_run_at || campaign.scheduled_at;

      const dailyLimit = db.getSessionEffectiveDailyLimit(session);
      const usedToday = dailyLimit > 0 ? db.countTodayOutboundMessages(campaign.session_id) : 0;
      const remainingDaily = dailyLimit > 0 ? Math.max(0, dailyLimit - usedToday) : remainingTargets.length;

      if (dailyLimit > 0 && remainingDaily === 0 && remainingTargets.length > 0) {
        const pausedQuotaCamp = db.updateScheduledCampaign(campaign.id, {
          next_run_at: getNextWibResetUtcSql(),
          recurrence_anchor_at: anchorAt,
          active_batch_id: batchId,
          error_message: `Menunggu kuota harian reset (${usedToday}/${dailyLimit})`,
        });
        emitCampaignUpdate(pausedQuotaCamp || campaign.id, { action: 'quota_deferred', last_run_id: batchId });
        continue;
      }

      const executableTargets =
        dailyLimit > 0 ? remainingTargets.slice(0, remainingDaily) : remainingTargets;
      let remainingAfterBatch = Math.max(0, remainingTargets.length - executableTargets.length);

      if (executableTargets.length === 0) {
        const nextRun =
          campaign.recurrence !== 'once'
            ? MessageComposer.computeNextRecurrence(anchorAt, campaign.recurrence, {
                advancePast: new Date(),
                cronExpression: campaign.cron_expression,
              })
            : null;
        const completedEmptyCamp = db.updateScheduledCampaign(campaign.id, {
          status: nextRun ? 'pending' : 'completed',
          next_run_at: nextRun,
          recurrence_anchor_at: nextRun,
          active_batch_id: null,
          last_run_at: nowSqliteUtc(),
          first_due_at: null,
          total_targets: allTargets.length,
          error_message:
            allTargets.length === 0
              ? 'Tidak ada kontak aktif yang memenuhi syarat'
              : null,
        });
        emitCampaignUpdate(completedEmptyCamp || campaign.id, { action: nextRun ? 'rescheduled' : 'completed' });
        campaignsProcessed += 1;
        continue;
      }

      const runningCamp = db.updateScheduledCampaign(campaign.id, {
        status: 'running',
        total_targets: allTargets.length,
        active_batch_id: batchId,
        recurrence_anchor_at: anchorAt,
        error_message: null,
        ...(isContinuingBatch ? {} : { dispatched_count: 0, delivered_count: 0, read_count: 0, failed_count: 0 }),
      });
      emitCampaignUpdate(runningCamp || campaign.id, { action: 'started', last_run_id: batchId });

      let campaignMediaItems =
        Array.isArray(campaign.media_items) && campaign.media_items.length > 0
          ? campaign.media_items.map((it) => ({
              url: it.url || it.mediaUrl || it.mediaRef,
              mimetype: it.mimetype || null,
              filename: it.filename || null,
              ...(it.caption !== undefined ? { caption: it.caption } : {}),
            }))
          : [];
      if (campaignMediaItems.length === 0) {
        if (campaign.media_url) {
          campaignMediaItems = [
            {
              url: campaign.media_url,
              mimetype: campaign.mimetype || null,
              filename: campaign.filename || null,
            },
          ];
        } else if (campaign.media_base64 && campaign.mimetype) {
          const cachedMedia = await mediaStore.storeBase64MediaAsync({
            base64: campaign.media_base64,
            mimetype: campaign.mimetype,
            filename: campaign.filename || 'attachment',
            subdir: 'outbound',
          });
          if (cachedMedia) {
            campaignMediaItems = [
              {
                url: cachedMedia.mediaRef,
                mimetype: cachedMedia.mimetype,
                filename: cachedMedia.filename,
              },
            ];
            db.updateScheduledCampaign(campaign.id, {
              media_url: cachedMedia.mediaRef,
              media_base64: null,
            });
          }
        }
      }
      if (campaignMediaItems.length > 0 && executableTargets.length > 1) {
        campaignMediaItems = await this._preStageRemoteMediaItems(campaignMediaItems);
      }
      const hasMedia = campaignMediaItems.length > 0;
      const primaryMedia = campaignMediaItems[0] || null;
      const effectiveMediaUrl = primaryMedia?.url || null;
      const primaryIsLocal = Boolean(effectiveMediaUrl && String(effectiveMediaUrl).startsWith('local://'));
      const campaignSendOpts =
        campaign.send_options && typeof campaign.send_options === 'object' ? campaign.send_options : {};
      const campSummary = formatRichContentSummary({
        hasMedia,
        location: campaignSendOpts.location,
        poll: campaignSendOpts.poll,
        contact: campaignSendOpts.contact,
        event: campaignSendOpts.event,
        template: campaignSendOpts.template,
        interactive: campaignSendOpts.interactive,
      });

      const priorDispatched = isContinuingBatch ? campaign.dispatched_count || 0 : 0;
      const priorFailed = isContinuingBatch ? campaign.failed_count || 0 : 0;
      let dispatchedThisRun = 0;
      let failedThisRun = 0;
      let haltedByOperator = false;
      const chunkSize = 250;

      for (let offset = 0; offset < executableTargets.length; offset += chunkSize) {
        if (this.shuttingDown) {
          haltedByOperator = true;
          break;
        }
        if (offset > 0) {
          const latestCampaign = db.getScheduledCampaignById(campaign.id);
          if (!latestCampaign || latestCampaign.status !== 'running') {
            haltedByOperator = true;
            break;
          }
        }

        const chunkTargets = executableTargets.slice(offset, offset + chunkSize);
        const composedList = [];
        const logEntries = [];

        for (let i = 0; i < chunkTargets.length; i += 1) {
          const target = chunkTargets[i];
          const composed = MessageComposer.composeMessage({
            body: campaign.message_body,
            variants: campaign.variants,
            variables: target.variables,
            session,
            recipientIndex: offset + i,
            variantMode: 'rotate',
          });
          composedList.push({ target, composed });
          logEntries.push({
            session_id: campaign.session_id,
            direction: 'outbound',
            target_number: target.phone_number,
            message_type: campSummary.messageType,
            content: composed || campSummary.preview || `[Media Campaign: ${campaign.title}]`,
            media_url: effectiveMediaUrl,
            media_mime: hasMedia ? primaryMedia?.mimetype || null : null,
            media_filename: hasMedia ? primaryMedia?.filename || null : null,
            media_items: campaignMediaItems,
            poll_options: campaignSendOpts.poll?.options || [],
            send_options: Object.keys(campaignSendOpts).length > 0 ? campaignSendOpts : null,
            status: 'queued',
            source_channel: 'automation',
            triggered_by: campaign.created_by
              ? `campaign:${campaign.id}:${campaign.created_by}`
              : `campaign:${campaign.id}`,
          });
        }

        let insertedLogs = [];
        let activeComposedList = composedList;
        let hitConcurrentQuotaExhaustion = false;
        if (typeof db.reserveDailyQuotaAndInsertLogs === 'function' && dailyLimit > 0) {
          let resv = db.reserveDailyQuotaAndInsertLogs({
            sessionId: campaign.session_id,
            dailyLimit,
            requestedCount: logEntries.length,
            entries: logEntries,
          });
          if (!resv.ok && resv.remaining > 0) {
            const allowedEntries = logEntries.slice(0, resv.remaining);
            activeComposedList = composedList.slice(0, resv.remaining);
            remainingAfterBatch += executableTargets.length - (offset + resv.remaining);
            hitConcurrentQuotaExhaustion = true;
            resv = db.reserveDailyQuotaAndInsertLogs({
              sessionId: campaign.session_id,
              dailyLimit,
              requestedCount: allowedEntries.length,
              entries: allowedEntries,
            });
          } else if (!resv.ok) {
            remainingAfterBatch += executableTargets.length - offset;
            hitConcurrentQuotaExhaustion = true;
          }
          if (!resv.ok) {
            break;
          }
          insertedLogs = resv.inserted;
        } else {
          insertedLogs = db.createMessageLogsBulk(logEntries);
        }
        const enqueuePayloads = insertedLogs.map((logRow, i) => ({
          logId: logRow.id,
          campaignId: campaign.id,
          to: activeComposedList[i].target.phone_number,
          message: activeComposedList[i].composed,
          respectQuietHours: respectQuiet,
          ...campaignSendOpts,
          ...(hasMedia
            ? {
                ...(primaryIsLocal
                  ? {
                      mediaRef: effectiveMediaUrl,
                      mimetype: primaryMedia.mimetype || 'application/octet-stream',
                      filename: primaryMedia.filename || 'attachment',
                    }
                  : { mediaUrl: effectiveMediaUrl }),
                mediaItems: campaignMediaItems,
                caption: activeComposedList[i].composed,
              }
            : {}),
        }));

        const runEntries = [];
        try {
          const infos = await QueueService.enqueueBulk(campaign.session_id, enqueuePayloads);
          if (insertedLogs.length <= 20) {
            for (let i = 0; i < insertedLogs.length; i += 1) {
              RealtimeBus.emitRealtime(
                'message:status',
                { ...insertedLogs[i], ...(infos[i]?.jobId ? { job_id: infos[i].jobId } : {}) },
                { scope: 'session', sessionId: campaign.session_id }
              );
            }
          } else {
            RealtimeBus.emitRealtime(
              'message:batch_queued',
              {
                session_id: campaign.session_id,
                count: insertedLogs.length,
                firstLogIds: insertedLogs.slice(0, 20).map((r) => r.id),
                status: 'queued',
                campaignId: campaign.id,
              },
              { scope: 'session', sessionId: campaign.session_id }
            );
          }
          for (let i = 0; i < activeComposedList.length; i += 1) {
            runEntries.push({
              campaign_id: campaign.id,
              batch_id: batchId,
              target_number: activeComposedList[i].target.phone_number,
              contact_name: activeComposedList[i].target.name || null,
              rendered_message: activeComposedList[i].composed,
              log_id: insertedLogs[i]?.id || null,
              status: 'queued',
            });
            dispatchedThisRun += 1;
          }
        } catch (err) {
          db.markLogListFailed(
            insertedLogs.map((row) => row.id),
            err.message
          );
          RealtimeBus.emitRealtime(
            'message:batch_failed',
            {
              session_id: campaign.session_id,
              count: insertedLogs.length,
              logIds: insertedLogs.slice(0, 50).map((r) => r.id),
              status: 'failed',
              error_message: err.message,
              campaignId: campaign.id,
            },
            { scope: 'session', sessionId: campaign.session_id }
          );
          for (let i = 0; i < activeComposedList.length; i += 1) {
            runEntries.push({
              campaign_id: campaign.id,
              batch_id: batchId,
              target_number: activeComposedList[i].target.phone_number,
              contact_name: activeComposedList[i].target.name || null,
              rendered_message: activeComposedList[i].composed,
              log_id: insertedLogs[i]?.id || null,
              status: 'failed',
              error_message: err.message,
            });
            failedThisRun += 1;
          }
        }
        db.recordScheduledCampaignRunsBulk(runEntries);
        const progressCamp = db.updateScheduledCampaign(campaign.id, {
          dispatched_count: priorDispatched + dispatchedThisRun,
          failed_count: priorFailed + failedThisRun,
        });
        emitCampaignUpdate(progressCamp || campaign.id, { action: 'progress', last_run_id: batchId });
        if (hitConcurrentQuotaExhaustion) break;
        await new Promise((resolve) => setImmediate(resolve));
      }

      const freshAfterChunks = db.getScheduledCampaignById(campaign.id);
      if (haltedByOperator || (freshAfterChunks && freshAfterChunks.status !== 'running')) {
        const haltedCamp = db.updateScheduledCampaign(campaign.id, {
          dispatched_count: priorDispatched + dispatchedThisRun,
          failed_count: priorFailed + failedThisRun,
        });
        emitCampaignUpdate(haltedCamp || campaign.id, { action: haltedCamp?.status || 'halted', last_run_id: batchId });
        campaignsProcessed += 1;
        continue;
      }

      if (remainingAfterBatch > 0) {
        const partialCamp = db.updateScheduledCampaign(campaign.id, {
          status: 'pending',
          next_run_at: getNextWibResetUtcSql(),
          recurrence_anchor_at: anchorAt,
          active_batch_id: batchId,
          last_run_at: dispatchedThisRun > 0 ? nowSqliteUtc() : campaign.last_run_at,
          first_due_at: null,
          total_targets: allTargets.length,
          dispatched_count: priorDispatched + dispatchedThisRun,
          failed_count: priorFailed + failedThisRun,
          error_message:
            dispatchedThisRun > 0
              ? `Sebagian dikirim (${dispatchedThisRun}), sisa ${remainingAfterBatch} menunggu reset kuota harian`
              : `Menunggu kuota harian reset (${dailyLimit}/${dailyLimit})`,
        });
        emitCampaignUpdate(partialCamp || campaign.id, { action: 'quota_deferred', last_run_id: batchId });
        campaignsProcessed += 1;
        continue;
      }

      const nextRun =
        campaign.recurrence !== 'once'
          ? MessageComposer.computeNextRecurrence(anchorAt, campaign.recurrence, {
              cronExpression: campaign.cron_expression,
              advancePast: new Date(),
            })
          : null;
      const allFailedRun = dispatchedThisRun === 0 && failedThisRun > 0;
      const allFailedOnce = campaign.recurrence === 'once' && allFailedRun;
      const initialDeliveryState = allFailedOnce
        ? 'failed'
        : dispatchedThisRun > 0
          ? 'in_progress'
          : 'completed';

      const finalCamp = db.updateScheduledCampaign(campaign.id, {
        status: allFailedOnce ? 'failed' : nextRun ? 'pending' : 'completed',
        delivery_state: initialDeliveryState,
        next_run_at: allFailedOnce ? campaign.next_run_at : nextRun,
        recurrence_anchor_at: allFailedOnce ? anchorAt : nextRun,
        active_batch_id: allFailedOnce || nextRun ? null : batchId,
        last_run_at: nowSqliteUtc(),
        first_due_at: null,
        total_targets: allTargets.length,
        dispatched_count:
          campaign.recurrence !== 'once' ? dispatchedThisRun : priorDispatched + dispatchedThisRun,
        failed_count: campaign.recurrence !== 'once' ? failedThisRun : priorFailed + failedThisRun,
        error_message: allFailedRun ? 'Gagal memasukkan target ke antrean pengiriman' : null,
      });
      emitCampaignUpdate(finalCamp || campaign.id, {
        action: allFailedOnce ? 'failed' : nextRun ? 'rescheduled' : 'completed',
        last_run_id: batchId,
      });
      campaignsProcessed += 1;
    }

    return { campaignsProcessed };
  }

  async processDueSchedules() {
    if (this.running) return { processed: 0, campaignsProcessed: 0 };
    this.running = true;
    let processed = 0;
    let campaignsProcessed = 0;

    try {
      const quietEnabled = db.getGatewaySetting('quiet_hours_enabled', 'false') === 'true';
      const quietStart = db.getGatewaySetting('quiet_hours_start', '21:00');
      const quietEnd = db.getGatewaySetting('quiet_hours_end', '07:00');
      const inQuietHours = quietEnabled && MessageComposer.isWithinQuietHours(quietStart, quietEnd);

      const dueList = db.getDueScheduledMessages(200);
      const quotaExhaustedSessions = new Set();
      const sessionTickCache = new Map();
      for (const item of dueList) {
        if (this.shuttingDown) break;
        if (quotaExhaustedSessions.has(item.session_id)) continue;

        let logEntry = null;
        try {
          let session = sessionTickCache.get(item.session_id);
          if (session === undefined) {
            session = db.getSessionById(item.session_id) || null;
            sessionTickCache.set(item.session_id, session);
          }
          if (!session) {
            db.updateScheduledMessageStatus(item.id, 'failed', 'Sesi tidak ditemukan', { clearFirstDue: true });
            continue;
          }

          if (inQuietHours && session.quiet_hours_respect_override !== false) {
            if (item.first_due_at) {
              db.updateScheduledMessage(item.id, { clear_first_due: true });
            }
            continue;
          }

          const runtime = SessionManager.getState(item.session_id);
          const status = runtime.status || session.status;
          if (!['connected', 'connecting', 'authenticated'].includes(status)) {
            if (status === 'hibernated') {
              SessionManager.wakeSessionIfHibernated(item.session_id).catch(() => {});
              continue;
            }
            if (['logged_out', 'auth_failed', 'qr_timeout'].includes(status)) {
              db.updateScheduledMessageStatus(
                item.id,
                'failed',
                `Sesi perlu ditautkan ulang (status: ${status})`,
                { clearFirstDue: true }
              );
              continue;
            }
            if (SessionManager.isRestoring) {
              continue;
            }
            const firstDue = item.first_due_at || nowSqliteUtc();
            if (!item.first_due_at) {
              db.touchScheduledMessageFirstDue(item.id, firstDue);
            }
            const firstDueMs = parseSqliteUtcMs(firstDue) || Date.now();
            if (Date.now() - firstDueMs > GRACE_WINDOW_MS) {
              db.updateScheduledMessageStatus(
                item.id,
                'failed',
                `Sesi tidak tersambung melewati masa tunggu (${status})`,
                { clearFirstDue: true }
              );
            }
            continue;
          }

          const rawTarget = String(item.target_number || '').trim();
          const isGroup = rawTarget.endsWith('@g.us');
          const isLid = rawTarget.endsWith('@lid');
          const rawPrefix = rawTarget.includes('@') ? rawTarget.split('@')[0] : rawTarget;
          const digits = !isGroup && !isLid ? normalizePhoneDigits(rawPrefix) : '';
          const contact = digits ? db.getSessionContactByPhone(item.session_id, digits) : null;
          const isGloballyBlocked =
            digits && typeof db.isNumberOptedOutOrBlocked === 'function'
              ? db.isNumberOptedOutOrBlocked(item.session_id, digits)
              : false;
          if (contact?.is_opted_out || isGloballyBlocked) {
            db.updateScheduledMessageStatus(
              item.id,
              'cancelled',
              isGloballyBlocked && !contact?.is_opted_out
                ? 'Kontak masuk Global Opt-Out / Blocklist'
                : 'Kontak berstatus Opt-Out',
              { clearFirstDue: true }
            );
            continue;
          }

          const composed = item.content
            ? MessageComposer.composeMessage({
                body: item.content,
                variables: {
                  ...(contact?.custom_fields || {}),
                  nama: contact?.name || '',
                  name: contact?.name || '',
                  nomor: item.target_number,
                  keterangan: contact?.notes || '',
                  notes: contact?.notes || '',
                },
                session,
              })
            : '';

          const schedMediaItems =
            Array.isArray(item.media_items) && item.media_items.length > 0
              ? item.media_items.map((it) => ({
                  url: it.url || it.mediaUrl || it.mediaRef,
                  mimetype: it.mimetype || null,
                  filename: it.filename || null,
                  ...(it.caption !== undefined ? { caption: it.caption } : {}),
                }))
              : item.media_url
                ? [{ url: item.media_url, mimetype: null, filename: null }]
                : [];
          const primarySchedMedia = schedMediaItems[0] || null;
          const primarySchedUrl = primarySchedMedia?.url || null;

          const schedSendOpts =
            item.send_options && typeof item.send_options === 'object' ? item.send_options : {};
          const schedSummary = formatRichContentSummary({
            hasMedia: schedMediaItems.length > 0,
            location: schedSendOpts.location,
            poll: schedSendOpts.poll,
            contact: schedSendOpts.contact,
            event: schedSendOpts.event,
            template: schedSendOpts.template,
            interactive: schedSendOpts.interactive,
          });
          const dailyLimit = db.getSessionEffectiveDailyLimit(session);
          const schedLogEntry = {
            session_id: item.session_id,
            direction: 'outbound',
            target_number: item.target_number,
            message_type: schedSummary.messageType,
            content: composed || schedSummary.preview || (schedMediaItems.length > 0 ? '[Media Terjadwal]' : ''),
            media_url: primarySchedUrl,
            media_mime: primarySchedMedia?.mimetype || null,
            media_filename: primarySchedMedia?.filename || null,
            media_items: schedMediaItems,
            poll_options: schedSendOpts.poll?.options || [],
            send_options: Object.keys(schedSendOpts).length > 0 ? schedSendOpts : null,
            status: 'queued',
            source_channel: 'automation',
            triggered_by: item.created_by ? `schedule:${item.created_by}` : `schedule:${item.id}`,
          };

          if (typeof db.reserveDailyQuotaAndInsertLogs === 'function') {
            const resv = db.reserveDailyQuotaAndInsertLogs({
              sessionId: item.session_id,
              dailyLimit,
              requestedCount: 1,
              entries: [schedLogEntry],
            });
            if (!resv.ok) {
              quotaExhaustedSessions.add(item.session_id);
              db.updateScheduledMessage(item.id, {
                scheduled_at: getNextWibResetUtcSql(),
                error_message: `Menunggu kuota harian reset (${resv.usedToday}/${resv.limit})`,
                clear_first_due: true,
              });
              continue;
            }
            logEntry = resv.inserted[0];
          } else {
            if (dailyLimit > 0) {
              const usedToday = db.countTodayOutboundMessages(item.session_id);
              if (usedToday >= dailyLimit) {
                quotaExhaustedSessions.add(item.session_id);
                db.updateScheduledMessage(item.id, {
                  scheduled_at: getNextWibResetUtcSql(),
                  error_message: `Menunggu kuota harian reset (${usedToday}/${dailyLimit})`,
                  clear_first_due: true,
                });
                continue;
              }
            }
            logEntry = db.createMessageLog(schedLogEntry);
          }

          const schedJob = await QueueService.enqueue(item.session_id, {
            logId: logEntry.id,
            to: item.target_number,
            message: composed,
            respectQuietHours: session.quiet_hours_respect_override !== false,
            ...schedSendOpts,
            ...(schedMediaItems.length > 0
              ? {
                  ...(String(primarySchedUrl || '').startsWith('local://')
                    ? {
                        mediaRef: primarySchedUrl,
                        mimetype: primarySchedMedia?.mimetype || 'application/octet-stream',
                        filename: primarySchedMedia?.filename || 'attachment',
                      }
                    : { mediaUrl: primarySchedUrl }),
                  mediaItems: schedMediaItems,
                  caption: composed,
                }
              : {}),
          });
          RealtimeBus.emitRealtime(
            'message:status',
            { ...logEntry, ...(schedJob?.jobId ? { job_id: schedJob.jobId } : {}) },
            { scope: 'session', sessionId: item.session_id }
          );

          const dispatchedSched = db.updateScheduledMessageStatus(item.id, 'dispatched', null, { clearFirstDue: true });
          emitScheduleUpdate(dispatchedSched || item.id, { action: 'dispatched' });
          processed += 1;
        } catch (itemErr) {
          appendFileLog('error', `[Scheduler] Schedule #${item.id} error: ${itemErr.message}`);
          if (logEntry?.id) {
            try {
              const failedSchedLog = db.updateMessageLogStatus(logEntry.id, {
                status: 'failed',
                error_message: itemErr.message,
              });
              if (failedSchedLog) {
                RealtimeBus.emitRealtime('message:status', failedSchedLog, {
                  scope: 'session',
                  sessionId: item.session_id,
                });
              }
            } catch {
              // Ignore teardown log error.
            }
          }
          try {
            const failedSched = db.updateScheduledMessageStatus(item.id, 'failed', itemErr.message, {
              clearFirstDue: true,
            });
            emitScheduleUpdate(failedSched || item.id, { action: 'failed' });
          } catch {
            // Ignore teardown status error.
          }
        }
      }

      const campRes = await this.processDueCampaigns();
      campaignsProcessed = campRes.campaignsProcessed;

      await WebhookService.processDueWebhookRetries().catch(() => {});
      await BackupService.maybeRunAutoBackup().catch(() => {});
      if (!this.lastHibernateCheckAt || Date.now() - this.lastHibernateCheckAt >= 60_000) {
        this.lastHibernateCheckAt = Date.now();
        await SessionManager.checkIdleHibernation().catch(() => {});
      }
      this._maybeAutoPrune();
      return { processed, campaignsProcessed };
    } finally {
      this.running = false;
    }
  }

  async _preStageRemoteMediaItems(items = []) {
    if (!Array.isArray(items) || items.length === 0) return items;
    const out = [];
    for (const item of items) {
      const rawUrl = item?.url || item?.mediaUrl;
      if (!rawUrl || String(rawUrl).startsWith('local://') || !/^https?:\/\//i.test(String(rawUrl))) {
        out.push(item);
        continue;
      }
      try {
        const fetched = await WebhookService._fetchBufferWithSsrfGuard(String(rawUrl), {
          maxBytes: 20 * 1024 * 1024,
          timeoutMs: 15000,
        });
        const resolvedName =
          item.filename ||
          fetched.filename ||
          mediaStore.extractFilenameFromUrl(fetched.url || rawUrl) ||
          'campaign-media';
        const mime =
          (item.mimetype && item.mimetype !== 'application/octet-stream' ? item.mimetype : '') ||
          (fetched.mimetype && fetched.mimetype !== 'application/octet-stream' ? fetched.mimetype : '') ||
          mediaStore.inferMimeFromFilename(resolvedName || rawUrl, 'application/octet-stream');
        if (mediaStore.isAllowedMediaMime(mime)) {
          const stored = await mediaStore.storeBase64MediaAsync({
            base64: fetched.buffer.toString('base64'),
            mimetype: mime,
            filename: resolvedName,
            subdir: 'outbound',
          });
          out.push({
            url: stored.mediaRef,
            mimetype: stored.mimetype,
            filename: stored.filename,
            ...(item.caption !== undefined ? { caption: item.caption } : {}),
          });
          continue;
        }
      } catch {
        // Fall back gracefully to direct URL delivery per job if pre-stage fetch fails.
      }
      out.push(item);
    }
    return out;
  }

  _maybeAutoPrune() {
    const now = Date.now();
    const maxMediaDiskMb = Number(db.getGatewaySetting('max_media_disk_mb', '0')) || 0;
    const alertDiskMb = Number(db.getGatewaySetting('admin_alert_disk_mb', '0')) || 0;
    const autoPruneEnabled = db.getGatewaySetting('auto_prune_enabled', 'false') === 'true';
    const chromiumCachePrune = db.getGatewaySetting('chromium_cache_prune_enabled', 'true') === 'true';

    if (!this.lastDiskCheckAt || now - this.lastDiskCheckAt >= 15 * 60 * 1000) {
      this.lastDiskCheckAt = now;
      if (!this._autoPrunePromises) this._autoPrunePromises = new Set();
      const diskTask = (async () => {
        try {
          if (maxMediaDiskMb > 0 && !this.shuttingDown && db.isDbOpen()) {
            const protectedRefs = db.getProtectedLocalMediaRefs();
            const quotaRes = mediaStore.enforceMediaDiskLimit(maxMediaDiskMb, protectedRefs);
            if (quotaRes.removed > 0) {
              appendFileLog(
                'info',
                `[DiskQuota] Menghapus ${quotaRes.removed} file media lama (${Math.round(quotaRes.freedBytes / 1024)} KB)`
              );
            }
          }
          if (alertDiskMb > 0 && !this.shuttingDown && db.isDbOpen() && typeof mediaStore.getGatewayDiskMetricsAsync === 'function') {
            const disk = await mediaStore.getGatewayDiskMetricsAsync();
            if (this.shuttingDown || !db.isDbOpen()) return;
            const dbMeta = db.getDbStatsMeta();
            const totalMb = Number((((disk.totalNonDbBytes || 0) + (dbMeta.sizeBytes || 0)) / (1024 * 1024)).toFixed(2));
            if (totalMb >= alertDiskMb) {
              WebhookService.dispatchAdminAlert('admin.high_disk_usage', {
                severity: 'warning',
                session_id: 'system',
                totalMB: totalMb,
                thresholdMB: alertDiskMb,
              }).catch(() => {});
            }
          }
        } catch {
          // Ignore background disk maintenance error
        }
      })().finally(() => {
        this._autoPrunePromises?.delete(diskTask);
      });
      this._autoPrunePromises.add(diskTask);
    }

    if (!this.lastCachePruneAt || now - this.lastCachePruneAt >= 24 * 60 * 60 * 1000) {
      this.lastCachePruneAt = now;
      if (chromiumCachePrune && typeof mediaStore.pruneChromiumAndGeoCachesAsync === 'function') {
        if (!this._autoPrunePromises) this._autoPrunePromises = new Set();
        const cacheTask = mediaStore
          .pruneChromiumAndGeoCachesAsync({
            activeSessionIds: new Set(SessionManager.clients.keys()),
            pruneChromiumCaches: true,
          })
          .then((res) => {
            if (res.removedFiles > 0) {
              appendFileLog(
                'info',
                `[Housekeeping] Memangkas ${res.removedFiles} file cache (${Math.round(res.freedBytes / (1024 * 1024))} MB)`
              );
            }
          })
          .catch(() => {})
          .finally(() => {
            this._autoPrunePromises?.delete(cacheTask);
          });
        this._autoPrunePromises.add(cacheTask);
      }
    }

    if (!autoPruneEnabled) return;
    if (now - this.lastPruneAt < 24 * 60 * 60 * 1000) return;

    const days = Number(db.getGatewaySetting('log_retention_days', '90')) || 90;
    db.pruneOldLogs(days);
    this.lastPruneAt = now;
  }

  start(intervalMs = 15000) {
    this.shuttingDown = false;
    if (this.timer) return;
    try {
      if (typeof db.recoverInterruptedCampaigns === 'function') {
        db.recoverInterruptedCampaigns();
      }
    } catch {
      // Ignore startup recovery issues if DB is not initialized in unit tests.
    }
    this.timer = setInterval(() => {
      this.processDueSchedules().catch((err) => {
        console.error('[Scheduler] Error:', err.message);
        appendFileLog('error', `[Scheduler] Interval error: ${err.message}`);
      });
    }, intervalMs);
    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async stopAndDrain(timeoutMs = 5000) {
    this.shuttingDown = true;
    this.stop();
    try {
      const deadline = Date.now() + Math.max(200, Number(timeoutMs) || 5000);
      while (this.running && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (this._autoPrunePromises && this._autoPrunePromises.size > 0) {
        await Promise.race([
          Promise.allSettled(Array.from(this._autoPrunePromises)),
          new Promise((resolve) => setTimeout(resolve, Math.max(200, deadline - Date.now()))),
        ]);
      }
    } finally {
      this.shuttingDown = false;
    }
  }
}

module.exports = new SchedulerService();
module.exports.SchedulerService = SchedulerService;
