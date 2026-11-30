const COLORS = {
  reset: '\x1b[0m',
  gray: '\x1b[90m',
  blue: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m',
  cyan: '\x1b[96m',
};

const ICONS = {
  INFO: 'ℹ️',
  WARN: '⚠️',
  ERROR: '❌',
  DEBUG: '🐞',
  SUCCESS: '✅',
};

const LEVEL_STYLE = {
  INFO: COLORS.green,
  WARN: COLORS.yellow,
  ERROR: COLORS.red,
  DEBUG: COLORS.magenta,
  SUCCESS: COLORS.cyan,
};

function time() {
  return new Date().toISOString().replace('T', ' ').replace('Z', '');
}

function pad(str, len) {
  return String(str).padEnd(len, ' ');
}

function formatMeta(meta) {
  if (!meta) return '';
  return `\n${JSON.stringify(meta, null, 2)}`;
}

function log(level, module, message, meta) {
  const color = LEVEL_STYLE[level] || COLORS.gray;
  const icon = ICONS[level] || '•';

  const ts = `${COLORS.gray}${time()}${COLORS.reset}`;
  const lvl = `${color}${icon} ${pad(level, 7)}${COLORS.reset}`;
  const mod = `${COLORS.blue}${pad(module, 18)}${COLORS.reset}`;

  console.log(`${ts} │ ${lvl} │ ${mod} │ ${message}${formatMeta(meta)}`);
}

const logger = {
  info(module, message, meta) {
    log('INFO', module, message, meta);
  },

  success(module, message, meta) {
    log('SUCCESS', module, message, meta);
  },

  warn(module, message, meta) {
    log('WARN', module, message, meta);
  },

  error(module, message, error) {
    log('ERROR', module, message);

    if (error) {
      console.log(
        `${COLORS.red}${error.stack || error}${COLORS.reset}`
      );
    }
  },

  debug(module, message, meta) {
    if (process.env.NODE_ENV === 'production') return;
    log('DEBUG', module, message, meta);
  },
};

module.exports = logger;