// cwd must stay this folder: Monitoring > Workers only shows processes started from it.
const common = {
  cwd: __dirname,
  exec_mode: "cluster", // lets `pm2 reload` start the new process before it stops the old one
  node_args: "--enable-source-maps",
  env: { NODE_ENV: "production" },
  kill_timeout: 12000, // the app takes up to 10 seconds to finish open requests
};

module.exports = {
  apps: [
    // Raise `instances` when one process is too busy.
    { ...common, name: "qwiksoo-api", script: "dist/server.js", instances: 1, max_memory_restart: "700M" },
    { ...common, name: "qwiksoo-socket", script: "dist/socket-server.js", instances: 2, max_memory_restart: "1G" },
    // Emails, clean-ups, backups. Set WORKER_QUEUES to give one queue a process of its own.
    { ...common, name: "qwiksoo-worker", script: "dist/worker.js", instances: 1, max_memory_restart: "500M" },
  ],
};
