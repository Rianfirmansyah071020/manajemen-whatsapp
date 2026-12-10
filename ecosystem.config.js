module.exports = {
  apps: [
    {
      name: 'wa-multi-gateway',
      script: './src/app.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      kill_timeout: 15000,
      exp_backoff_restart_delay: 2000,
      max_memory_restart: '1500M',
      // Node 24+ handles OS System CA automatically via TRUST_SYSTEM_CA=true in WebhookService;
      // optionally uncomment node_args below if global modules also need OS certificates:
      // node_args: '--use-system-ca',
      env: {
        NODE_ENV: 'production',
        TZ: 'Asia/Jakarta',
        GATEWAY_ROLE: 'all',
      },
    },
    // Multi-role optional split (require REDIS_ENABLED=true):
    // Set GATEWAY_ROLE=api on HTTP/Socket process & run ./src/worker.js on dedicated Chromium/Queue worker.
    // {
    //   name: 'wa-gateway-worker',
    //   script: './src/worker.js',
    //   instances: 1,
    //   exec_mode: 'fork',
    //   autorestart: true,
    //   kill_timeout: 20000,
    //   max_memory_restart: '2000M',
    //   env: {
    //     NODE_ENV: 'production',
    //     TZ: 'Asia/Jakarta',
    //     GATEWAY_ROLE: 'worker',
    //   },
    // },
  ],
};
