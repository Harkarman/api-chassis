import {HttpError} from '../errors';

/** The parts of an SQS record the chassis reads. */
export interface SqsRecord {
  messageId: string;
  receiptHandle?: string;
  body: string;
  attributes?: Record<string, string | undefined>;
  messageAttributes?: Record<string, any>;
  eventSourceARN?: string;
  [key: string]: any;
}

export interface SqsEvent {
  Records?: SqsRecord[];
}

/** What a handler for an SQS event source returns. */
export interface SqsBatchResponse {
  batchItemFailures: {itemIdentifier: string}[];
}

/** One message, as the processor receives it. */
export interface SqsMessage<T = any> {
  /** The body, parsed as JSON (or the raw text with `body: 'text'`). */
  body: T;
  rawBody: string;
  messageId: string;
  /** Set for FIFO queues. */
  groupId?: string;
  /** How many times SQS has delivered this message, this time included. */
  receiveCount: number;
  /** The queue's name, from the event source ARN. */
  queue?: string;
  attributes: Record<string, string | undefined>;
  messageAttributes: Record<string, any>;
  record: SqsRecord;
  context?: unknown;
}

export function queueName(record: SqsRecord) {
  return record.eventSourceARN?.split(':').pop();
}

/** Builds the processor's message, with the body still as text. */
export function toSqsMessage(record: SqsRecord, context?: unknown): SqsMessage {
  const attributes = record.attributes ?? {};
  return {
    body: record.body,
    rawBody: record.body,
    messageId: record.messageId,
    groupId: attributes.MessageGroupId,
    receiveCount: Number(attributes.ApproximateReceiveCount ?? 1),
    queue: queueName(record),
    attributes,
    messageAttributes: record.messageAttributes ?? {},
    record,
    context,
  };
}

/** Parses a message body as JSON. Throws a 400 when it isn't. */
export function parseJsonBody(body: string) {
  try {
    return JSON.parse(body);
  } catch {
    throw new HttpError(400, 'Message body is not valid JSON');
  }
}

/**
 * Splits a batch into groups that must run in order: one per FIFO message
 * group, in the order they arrived, and one per message for standard queues.
 */
export function orderedGroups(records: SqsRecord[]): SqsRecord[][] {
  const groups = new Map<string, SqsRecord[]>();
  for (const record of records) {
    const key =
      record.attributes?.MessageGroupId !== undefined
        ? `group:${record.attributes.MessageGroupId}`
        : `message:${record.messageId}`;
    const group = groups.get(key);
    if (group) {
      group.push(record);
    } else {
      groups.set(key, [record]);
    }
  }
  return [...groups.values()];
}

/** Runs `task` for each item, at most `concurrency` at a time. */
export async function eachWithConcurrency<T>(
  items: T[],
  concurrency: number,
  task: (item: T) => Promise<void>
) {
  let next = 0;
  const workers = Array.from(
    {length: Math.max(1, Math.min(concurrency, items.length))},
    async () => {
      while (next < items.length) {
        await task(items[next++]);
      }
    }
  );
  await Promise.all(workers);
}

/**
 * The input of a scheduled invocation. EventBridge rules without `input`
 * send a "Scheduled Event" whose input is its `detail`; with `input` (or
 * from EventBridge Scheduler), the event is the input itself.
 */
export function scheduleInput(event: any) {
  if (
    event &&
    typeof event === 'object' &&
    event.source === 'aws.events' &&
    event['detail-type'] === 'Scheduled Event'
  ) {
    return event.detail ?? {};
  }
  return event;
}
