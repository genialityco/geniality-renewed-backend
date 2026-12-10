import { FocusRow, focusIds } from './genon-focus';

const row = (id: string, over: Partial<FocusRow> = {}): FocusRow => ({
  _id: id,
  user_id: 'u1',
  event_id: `ev-${id}`,
  segment: 'abandon',
  last_activity_at: null,
  enrolled_at: null,
  ...over,
});

describe('focusIds: curso más reciente de cada persona', () => {
  it('elige el curso con la actividad más reciente', () => {
    const ids = focusIds([
      row('a', { segment: 'inactive', last_activity_at: new Date('2026-11-01') }),
      row('b', { segment: 'active', last_activity_at: new Date('2026-12-05') }),
      row('c', { segment: 'abandon', enrolled_at: new Date('2026-10-01') }),
    ]);
    expect([...ids]).toEqual(['b']);
  });

  it('un curso recién abierto cuenta aunque aún no tenga actividad', () => {
    const ids = focusIds([
      row('a', { segment: 'inactive', last_activity_at: new Date('2026-11-01') }),
      row('b', { segment: 'waiting', enrolled_at: new Date('2026-12-08') }),
    ]);
    expect([...ids]).toEqual(['b']);
  });

  it('quien terminó un curso pasa al siguiente que tiene pendiente', () => {
    const ids = focusIds([
      row('a', { segment: 'graduated', last_activity_at: new Date('2026-12-08') }),
      row('b', { segment: 'abandon', enrolled_at: new Date('2026-06-01') }),
    ]);
    expect([...ids]).toEqual(['b']);
  });

  it('si terminó todos, el foco es el último que terminó', () => {
    const ids = focusIds([
      row('a', { segment: 'graduated', last_activity_at: new Date('2026-12-08') }),
      row('b', { segment: 'graduated', last_activity_at: new Date('2026-06-01') }),
    ]);
    expect([...ids]).toEqual(['a']);
  });

  it('una inscripción retirada no es foco si hay otra', () => {
    const ids = focusIds([
      row('a', { exited: true, last_activity_at: new Date('2026-12-08') }),
      row('b', { enrolled_at: new Date('2026-06-01') }),
    ]);
    expect([...ids]).toEqual(['b']);
  });

  it('una por persona, y el empate se resuelve igual siempre', () => {
    const at = new Date('2026-12-01');
    const rows = [
      row('b', { enrolled_at: at, event_id: 'ev2' }),
      row('a', { enrolled_at: at, event_id: 'ev1' }),
      row('c', { user_id: 'u2', enrolled_at: at }),
    ];
    expect(focusIds(rows)).toEqual(new Set(['a', 'c']));
    expect(focusIds([...rows].reverse())).toEqual(new Set(['a', 'c']));
  });
});
