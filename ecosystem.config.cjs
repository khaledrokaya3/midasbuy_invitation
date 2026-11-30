module.exports = {
  apps: [{
    name: "mediasbuy-bot",
    script: "index.js",
    exec_mode: "fork",
    instances: 1,

    autorestart: true,
    max_restarts: 20,
    min_uptime: "30s",

    max_memory_restart: "3G",

    kill_timeout: 30000,
    listen_timeout: 30000,

    node_args: "--expose-gc",

    env: {
      NODE_ENV: "production"
    },

    error_file: "./logs/error.log",
    out_file: "./logs/out.log",
    merge_logs: true
  }]
}