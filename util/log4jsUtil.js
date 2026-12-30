const path = require('path');
const log4js = require('log4js');

const LOG_DIR = process.env.HUYA_LOG_DIR || path.join(__dirname, '../logs');
const ROTATION = {
    alwaysIncludePattern: true,
    numBackups: 10,
    maxLogSize: 10 * 1024 * 1024,
    compress: true,
    pattern: '-yyyy-MM-dd.log',
    encoding: 'utf-8'
};
const layout = {
    type: 'pattern',
    pattern: '[%d{yyyy-MM-dd hh:mm:ss.SSS}] [%p] - %m'
};

function dateFile(filename) {
    return { type: 'dateFile', filename: path.join(LOG_DIR, filename), ...ROTATION, layout };
}

log4js.configure({
    appenders: {
        console: { type: 'console', layout },
        data_file: dateFile('log'),
        error_file: dateFile('log_error'),
        data_file_2: dateFile('log2'),
        error_file_2: dateFile('log2_error'),
        docker_file: {
            type: 'file', filename: path.join(LOG_DIR, 'docker.log'),
            maxLogSize: 10 * 1024 * 1024, backups: 2, compress: false,
            layout: { type: 'pattern', pattern: '%m' }
        }
    },
    categories: {
        default: { appenders: ['data_file', 'console'], level: 'info' },
        default_2: { appenders: ['data_file_2', 'console'], level: 'info' },
        production: { appenders: ['data_file'], level: 'warn' },
        console: { appenders: ['console'], level: 'debug' },
        debug: { appenders: ['console'], level: 'debug' },
        error_log: { appenders: ['error_file', 'console'], level: 'error' },
        docker_log: { appenders: ['docker_file'], level: 'info' }
    }
});

const log = log4js.getLogger('default');
const log2 = log4js.getLogger('default_2');
const error = log4js.getLogger('error_log');
module.exports = log;
module.exports.log2 = log2;
module.exports.error = function(message, ...args) {
    error.error(message, ...args);
};
module.exports.dockerLog = log4js.getLogger('docker_log');
