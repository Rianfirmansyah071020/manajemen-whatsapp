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
      env: {
        NODE_ENV: 'production',
        TZ: 'Asia/Jakarta',
      },
    },
  ],
};
