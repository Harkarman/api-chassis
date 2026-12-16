import {describe, expect, it} from 'vitest';
import {
  eachWithConcurrency,
  orderedGroups,
  parseJsonBody,
  scheduleInput,
  toSqsMessage,
} from '../../src/lambda/events';

const record = (messageId: string, groupId?: string) => ({
  messageId,
  body: '{}',
  attributes: groupId ? {MessageGroupId: groupId} : {},
});

describe('orderedGroups', () => {
  it('gives each standard-queue message its own group', () => {
    expect(orderedGroups([record('1'), record('2')])).toEqual([
      [record('1')],
      [record('2')],
    ]);
  });

  it('keeps FIFO messages of a group together, in order', () => {
    const groups = orderedGroups([
      record('a1', 'a'),
      record('b1', 'b'),
      record('a2', 'a'),
    ]);
    expect(groups.map(g => g.map(r => r.messageId))).toEqual([
      ['a1', 'a2'],
      ['b1'],
    ]);
  });
});

describe('eachWithConcurrency', () => {
  it('never runs more than the limit at once', async () => {
    let running = 0;
    let peak = 0;
    const seen: number[] = [];
    await eachWithConcurrency([1, 2, 3, 4, 5], 2, async item => {
      running++;
      peak = Math.max(peak, running);
      await new Promise(resolve => setTimeout(resolve, 5));
      seen.push(item);
      running--;
    });
    expect(peak).toBe(2);
    expect(seen.sort()).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('toSqsMessage', () => {
  it('reads the FIFO group, receive count and queue name', () => {
    const message = toSqsMessage({
      messageId: 'm1',
      body: '{"a":1}',
      attributes: {MessageGroupId: 'g', ApproximateReceiveCount: '3'},
      eventSourceARN: 'arn:aws:sqs:ap-south-1:123:dev-crm-sync.fifo',
    });
    expect(message).toMatchObject({
      body: '{"a":1}',
      groupId: 'g',
      receiveCount: 3,
      queue: 'dev-crm-sync.fifo',
    });
    expect(parseJsonBody(message.rawBody)).toEqual({a: 1});
  });

  it('rejects bodies that are not JSON with a 400', () => {
    expect(() => parseJsonBody('nope')).toThrow(/not valid JSON/);
  });
});

describe('scheduleInput', () => {
  it('unwraps EventBridge scheduled events', () => {
    expect(
      scheduleInput({
        source: 'aws.events',
        'detail-type': 'Scheduled Event',
        detail: {},
      })
    ).toEqual({});
  });

  it('passes a configured input through as is', () => {
    expect(scheduleInput({token_name: 'access_token'})).toEqual({
      token_name: 'access_token',
    });
  });
});
