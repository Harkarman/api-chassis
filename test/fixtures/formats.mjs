// Response and error formats configured by a project with its own error
// classes, like an app's own AppError/ExpectedError.
export class AppError extends Error {
  constructor(
    message,
    {statusCode = 400, suppressAlert = false, errPayload} = {}
  ) {
    super(message);
    this.statusCode = statusCode;
    this.suppressAlert = suppressAlert;
    this.errPayload = errPayload;
  }
}

/** Errors whose message and payload are safe to show the client. */
export class ExpectedError extends AppError {}

/** Statuses passed to `errors.report`, for the tests to inspect. */
export const reported = [];

export default {
  response: {
    format: ({data, status}) => ({status, message: 'success', payload: data}),
  },
  errors: {
    classify(error) {
      if (error instanceof AppError) {
        return {
          status: error.statusCode,
          report: !error.suppressAlert,
          message:
            error instanceof ExpectedError
              ? error.message
              : 'Something went wrong',
        };
      }
    },
    format: ({status, message, error}) => ({
      status,
      errorMsg: message,
      payload: error instanceof ExpectedError ? (error.errPayload ?? {}) : {},
    }),
    report: info => {
      reported.push(info.status);
    },
  },
};
