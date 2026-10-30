// Routes added by the start scripts, after `chassis.ready`.
import {loggedIn} from 'api-chassis';

export default function addRoutes(chassis) {
  chassis
    .route('get', '/skills', {
      validate: {
        query: {
          async validateAsync(query) {
            if (!query.searchText) throw new Error('"searchText" is required');
            return query;
          },
        },
      },
      handler: ({query}) => ({skills: [query.searchText]}),
    })
    .route('post', '/me/:thing', {
      before: [loggedIn],
      handler: ({params, body}) => ({params, body}),
    })
    .route('post', '/created', {
      auth: false,
      handler: ({res}) => {
        res.status(201);
        return {created: true};
      },
    });
}

// Throws the error classes from ../formats.mjs.
export async function addFormatRoutes(chassis) {
  const {AppError, ExpectedError} = await import('../formats.mjs');
  chassis
    .route('get', '/expected-error', {
      auth: false,
      handler: () => {
        throw new ExpectedError('Job is closed', {
          statusCode: 409,
          suppressAlert: true,
          errPayload: {jobId: 'j1'},
        });
      },
    })
    .route('get', '/app-error', {
      auth: false,
      handler: () => {
        throw new AppError('pg: relation missing', {statusCode: 502});
      },
    });
}
