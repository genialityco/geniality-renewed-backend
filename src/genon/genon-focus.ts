import type { GenOnSegment } from './schemas/genon-program.schema';

/** Lo que se necesita de una inscripción para elegir el curso foco. */
export interface FocusRow {
  _id: unknown;
  user_id: string;
  event_id: string;
  segment: GenOnSegment;
  exited?: boolean;
  without_course?: boolean;
  last_activity_at?: Date | string | null;
  enrolled_at?: Date | string | null;
}

const time = (d: Date | string | null | undefined) => (d ? new Date(d).getTime() || 0 : 0);

/** Última vez que la persona tocó el curso: su última actividad o cuando lo abrió. */
export function lastTouch(r: FocusRow): number {
  return Math.max(time(r.last_activity_at), time(r.enrolled_at));
}

/**
 * Curso foco de cada persona (programas con `focus_latest_course`): el que
 * tocó más recientemente. Primero los cursos en los que sigue (no retirada),
 * luego los que no ha terminado (un egresado no lleva secuencia: así, quien
 * terminó un curso recibe la del siguiente que tenga pendiente) y los cursos
 * reales antes que el de entrada de quien aún no abre ninguno. Empate: el
 * id del curso, para que la elección sea estable.
 *
 * Devuelve los ids de las inscripciones foco (una por persona).
 */
export function focusIds(rows: FocusRow[]): Set<string> {
  const rank = (r: FocusRow) => [r.exited ? 1 : 0, r.segment === 'graduated' ? 1 : 0, r.without_course ? 1 : 0];
  const better = (a: FocusRow, b: FocusRow) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] < rb[i];
    const ta = lastTouch(a);
    const tb = lastTouch(b);
    if (ta !== tb) return ta > tb;
    return String(a.event_id) < String(b.event_id);
  };
  const best = new Map<string, FocusRow>();
  for (const r of rows) {
    const prev = best.get(r.user_id);
    if (!prev || better(r, prev)) best.set(r.user_id, r);
  }
  return new Set([...best.values()].map((r) => String(r._id)));
}
