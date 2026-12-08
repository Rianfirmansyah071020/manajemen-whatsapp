'use strict';

require('dotenv').config();
if (!process.env.GATEWAY_ROLE) {
  process.env.GATEWAY_ROLE = 'worker';
}

const { startWorker } = require('./app');

startWorker().catch((err) => {
  console.error('[Fatal Worker] Gagal menjalankan worker gateway:', err);
  process.exit(1);
});
