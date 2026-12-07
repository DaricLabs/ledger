import { UnavailableEventPublisher } from './unavailable-event-publisher.adapter.js';

describe('UnavailableEventPublisher', () => {
  it('always rejects, so the relay never marks an event as published', async () => {
    const publisher = new UnavailableEventPublisher();

    await expect(publisher.publish([], new AbortController().signal)).rejects.toThrow(
      'refusing to mark events as published',
    );
  });
});
