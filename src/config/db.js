'use strict';

const core = require('../db/core');
const schema = require('../db/schema');
const tokens = require('../db/tokens');
const sessions = require('../db/sessions');
const users = require('../db/users');
const messages = require('../db/messages');
const contacts = require('../db/contacts');
const automation = require('../db/automation');
const maintenance = require('../db/maintenance');
const apiLogs = require('../db/apiLogs');

module.exports = {
  initDb: schema.initDb,
  listSchemaMigrations: schema.listSchemaMigrations,
  getDb: core.getDb,
  closeDb: core.closeDb,
  isDbOpen: core.isDbOpen,
  pingDb: core.pingDb,
  parseStrictBoolean: core.parseStrictBoolean,
  invalidateGatewaySummaryStatsCache: core.invalidateGatewaySummaryStatsCache,
  invalidateMessageTokenCache: core.invalidateMessageTokenCache,
  invalidateRuntimeCaches: core.invalidateRuntimeCaches,
  setCacheInvalidationPublisher: core.setCacheInvalidationPublisher,
  setCustomSynonymsInvalidator: core.setCustomSynonymsInvalidator,
  setAuditLogObserver: core.setAuditLogObserver,
  setCampaignTouchedObserver: core.setCampaignTouchedObserver,
  setMetricsMutationObserver: core.setMetricsMutationObserver,
  notifyCampaignsTouched: core.notifyCampaignsTouched,
  notifyMetricsMutation: core.notifyMetricsMutation,
  getGatewaySetting: core.getGatewaySetting,
  getAllGatewaySettings: core.getAllGatewaySettings,
  setGatewaySettings: core.setGatewaySettings,
  canonicalPeerKey: core.canonicalPeerKey,
  getDbStatsMeta: core.getDbStatsMeta,
  ...sessions,
  ...users,
  ...messages,
  ...contacts,
  ...automation,
  ...tokens,
  ...maintenance,
  ...apiLogs,
};
