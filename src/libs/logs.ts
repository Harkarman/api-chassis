import winston from 'winston';
import type {LoggerOptions} from 'express-winston';
import {lazy} from './dependency';

const expressWinston =
  lazy<typeof import('express-winston')>('express-winston');

export class InternalLogs {
  static middleware(loggerOptions?: Partial<LoggerOptions>) {
    return expressWinston().logger({
      transports: [new winston.transports.Console()],
      format: winston.format.combine(winston.format.json()),
      meta: true, // optional: control whether you want to log the meta data about the request (default to true)
      msg: 'HTTP {{req.method}} {{req.url}}', // optional: customize the default logging message. E.g. "{{res.statusCode}} {{req.method}} {{res.responseTime}}ms {{req.url}}"
      expressFormat: true, // Use the default Express/morgan request formatting. Enabling this will override any msg if true. Will only output colors with colorize set to true
      colorize: false, // Color the text and status code, using the Express/morgan color palette (text: gray, status: default green, 3XX cyan, 4XX yellow, 5XX red).
      ignoreRoute: function (req, res) {
        return false;
      }, // optional: allows to skip some log messages based on request and/or response
      // Keep credentials out of the request logs.
      headerBlacklist: [
        'authorization',
        'proxy-authorization',
        'cookie',
        'internaltoken',
      ],
      ...(loggerOptions ?? {}),
    });
  }
}
