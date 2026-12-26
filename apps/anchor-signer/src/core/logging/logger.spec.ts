import { createLogger } from './logger.js';

function capture(level: 'info' | 'warn' | 'silent') {
  const lines: string[] = [];
  const logger = createLogger({ serviceName: 'test', level, write: (line) => lines.push(line) });
  return { lines, logger };
}

describe('createLogger', () => {
  it('writes one JSON line with the level, the service and the fields', () => {
    const { lines, logger } = capture('info');

    logger.info('hello', { ledgerId: 'a' });

    expect(lines).toHaveLength(1);
    expect(lines[0].endsWith('\n')).toBe(true);
    expect(JSON.parse(lines[0])).toMatchObject({
      level: 30,
      service: 'test',
      msg: 'hello',
      ledgerId: 'a',
    });
  });

  it('drops lines below the level', () => {
    const { lines, logger } = capture('warn');

    logger.info('quiet');
    logger.warn('loud');

    expect(lines).toHaveLength(1);
  });

  it('writes nothing when silent', () => {
    const { lines, logger } = capture('silent');

    logger.error('nothing');

    expect(lines).toHaveLength(0);
  });

  it('writes audit lines at every level', () => {
    const { lines, logger } = capture('silent');

    logger.audit('signed');

    expect(JSON.parse(lines[0])).toMatchObject({ msg: 'signed', audit: true });
  });

  it('keeps the message and the stack of an error', () => {
    const { lines, logger } = capture('info');

    logger.error('failed', { error: new TypeError('broken') });

    expect(JSON.parse(lines[0])).toMatchObject({
      error: { type: 'TypeError', message: 'broken' },
    });
  });

  it('does not let a field replace the message or the level', () => {
    const { lines, logger } = capture('info');

    logger.info('real', { msg: 'fake', level: 1 });

    expect(JSON.parse(lines[0])).toMatchObject({ msg: 'real', level: 30 });
  });
});
