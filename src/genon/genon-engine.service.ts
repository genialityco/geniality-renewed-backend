import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { CourseSnapshotsService } from 'src/course-snapshots/course-snapshots.service';
import {
  DeliveryResult,
  EngagementLogService,
  phoneTail,
} from 'src/engagement/engagement-log.service';
import { WhatsappGatewayClient } from 'src/reminders/whatsapp-gateway.client';
import { Event } from 'src/events/schemas/event.schema';
import { Organization } from 'src/organizations/schemas/organization.schema';
import { OrganizationUser } from 'src/organization-users/schemas/organization-user.schema';
import { User } from 'src/users/schemas/user.schema';
import { ProgressEvent } from 'src/progress-events/schemas/progress-event.schema';
import { AuthLinksService } from 'src/auth-links/auth-links.service';
import { hasWhatsappConsent } from 'src/common/whatsapp-consent';
import {
  maskPhone,
  resolveEmail,
  resolveName,
  resolvePhone,
} from 'src/reminders/contact.util';
import {
  GenOnFlowSegment,
  GenOnProgram,
  GenOnSegment,
  GenOnStep,
  GenOnVariant,
} from './schemas/genon-program.schema';
import { GenOnEnrollment } from './schemas/genon-enrollment.schema';
import { GenOnTemplate } from './schemas/genon-template.schema';
import { GenOnTemplatesService } from './genon-templates.service';
import { ADMIN_ROLES } from './genon-programs.service';
import {
  CourseData,
  CourseStats,
  GenOnContextService,
  PersonContext,
} from './genon-context.service';
import {
  classifySegment,
  isHoldout,
  localDate,
  nextStep,
  orderedSteps,
  pickVariant,
  slotFor,
  spreadSlots,
  stepSendTime,
  validSlots,
  zonedTime,
} from './genon-schedule';
import { segmentRecovery } from './genon-slot-results';
import { focusIds } from './genon-focus';
import {
  buildSendComponents,
  extractVariables,
  renderText,
} from './genon-variables';

const DAY_MS = 24 * 60 * 60 * 1000;
const FLOW_SEGMENTS: GenOnFlowSegment[] = ['abandon', 'inactive'];
const NO_CHALLENGE_REASON =
  'Este usuario no tiene una actividad para el reto: ya completó las habilitadas o no tienen preguntas suficientes. El envío real omitiría este toque; habilita más actividades en Cursos y retos.';
/** Asignaciones por variante en esta pasada, por toque y grupo ("1.2:envio") */
type VariantCounts = Map<string, Record<string, number>>;

/** Clave del toque en `variant_picks` ("1.2" → "1_2": el punto anida en Mongo). */
const pickKey = (stepKey: string) => stepKey.replace(/\./g, '_');

// Envíos máximos por programa en cada ejecución del cron (cada 15 min).
// Se configura con GENON_MAX_SENDS_PER_RUN; 40 si falta o no es válido.
export const DEFAULT_MAX_SENDS_PER_RUN = 40;
export function maxSendsPerRun(): number {
  const value = Number(process.env.GENON_MAX_SENDS_PER_RUN);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_MAX_SENDS_PER_RUN;
}
// Al reprogramar (segmentar, reasignar), una franja de hoy que pasó hace
// menos de esto aún sale hoy (atrasada) en vez de correrse al día siguiente:
// la segmentación corre antes del despacho y el cron va cada 15 min
export const RESCHEDULE_GRACE_MS = 60 * 60 * 1000;

function idVariants(id: unknown): any[] {
  const raw = String(id);
  return Types.ObjectId.isValid(raw) && String(new Types.ObjectId(raw)) === raw
    ? [raw, new Types.ObjectId(raw)]
    : [raw];
}

/**
 * Payload de un botón de respuesta rápida: "gn:<inscripción>:<acción>". El
 * reto del video lleva además el id del video, que solo se conoce al enviar.
 */
export function buttonPayload(
  enrollmentId: string,
  action: string | undefined,
  data?: Record<string, string>,
): string {
  if (action === 'challenge_video' && data?.video_id) {
    return `gn:${enrollmentId}:challenge_video:${data.video_id}`;
  }
  return `gn:${enrollmentId}:${action}`;
}

export interface Person {
  userId: string;
  name: string;
  email: string;
  phone: string | null;
  consent: boolean;
}

/** Lo que pasó con un inscrito en una ejecución (para el reporte y las pruebas). */
export interface DispatchOutcome {
  enrollment_id: string;
  user_id: string;
  event_id: string;
  segment: GenOnSegment;
  step: string | null;
  result:
    | 'sent'
    | 'fallback_email'
    | 'planned'
    | 'holdout'
    | 'capped'
    | 'duplicate'
    | 'skipped'
    | 'error';
  reason?: string;
}

interface CourseCache {
  course: CourseData;
  stats: CourseStats;
}

/**
 * Motor de Gen.ON: clasifica a diario a los inscritos de cada programa por
 * segmento y envía los toques de su secuencia cuando les toca, en su franja,
 * respetando el tope semanal y el grupo de control.
 */
@Injectable()
export class GenOnEngineService {
  private readonly logger = new Logger(GenOnEngineService.name);

  constructor(
    @InjectModel(GenOnProgram.name)
    private readonly programModel: Model<GenOnProgram>,
    @InjectModel(GenOnEnrollment.name)
    private readonly enrollmentModel: Model<GenOnEnrollment>,
    @InjectModel(Event.name) private readonly eventModel: Model<Event>,
    @InjectModel(Organization.name)
    private readonly organizationModel: Model<Organization>,
    @InjectModel(OrganizationUser.name)
    private readonly organizationUserModel: Model<OrganizationUser>,
    @InjectModel(User.name) private readonly userModel: Model<User>,
    private readonly templates: GenOnTemplatesService,
    private readonly context: GenOnContextService,
    private readonly snapshots: CourseSnapshotsService,
    private readonly engagementLog: EngagementLogService,
    private readonly gateway: WhatsappGatewayClient,
    @InjectModel(ProgressEvent.name)
    private readonly progressEventModel: Model<ProgressEvent>,
    private readonly authLinks?: AuthLinksService,
  ) {}

  // ───────────────────────── Ejecución ─────────────────────────

  /**
   * Una pasada del programa: segmenta si aún no se hizo hoy (o si se fuerza)
   * y despacha los toques que ya tocan. En simulación nada se envía.
   */
  async runProgram(
    program: GenOnProgram,
    now: Date,
    opts: {
      forceSegment?: boolean;
      dryRun?: boolean;
      budget?: number;
      /** Solo en simulación: también planea lo programado hasta esta hora */
      planUntil?: Date;
    } = {},
  ) {
    const dryRun = opts.dryRun || program.mode === 'dry_run';
    const today = localDate(now, program.timezone);
    let segmentation: Awaited<ReturnType<typeof this.segment>> | null = null;
    if (opts.forceSegment || program.last_segmented_on !== today) {
      segmentation = await this.segment(program, now);
      await this.programModel
        .updateOne(
          { _id: program._id },
          { $set: { last_segmented_on: today, last_run_at: now } },
        )
        .exec();
    } else {
      await this.programModel
        .updateOne({ _id: program._id }, { $set: { last_run_at: now } })
        .exec();
      await this.resegmentProgressed(program, now);
    }
    const outcomes = await this.dispatch(
      program,
      now,
      dryRun,
      opts.budget ?? maxSendsPerRun(),
      dryRun ? opts.planUntil : undefined,
    );
    return { segmentation, outcomes };
  }

  /** Cursos del programa: los elegidos o todos los de sus organizaciones. */
  async programEvents(program: GenOnProgram) {
    const filter: Record<string, any> = program.event_ids?.length
      ? {
          _id: {
            $in: program.event_ids
              .filter((id) => Types.ObjectId.isValid(id))
              .map((id) => new Types.ObjectId(id)),
          },
        }
      : {
          organizer_id: {
            $in: program.organization_ids.flatMap((id) => idVariants(id)),
          },
        };
    const events = await this.eventModel.collection
      .find(filter, { projection: { name: 1, organizer_id: 1 } })
      .toArray();
    // Por seguridad, solo cursos de las organizaciones del programa
    const orgs = new Set(program.organization_ids.map(String));
    return events.filter((e: any) => orgs.has(String(e.organizer_id)));
  }

  // ───────────────────────── Segmentación ─────────────────────────

  async segment(program: GenOnProgram, now: Date) {
    const counts: Record<string, number> = {};
    const add = (n: Record<string, number>) => {
      for (const [k, v] of Object.entries(n)) counts[k] = (counts[k] || 0) + v;
    };
    let courses = 0;
    const events = await this.programEvents(program);
    for (const event of events) {
      try {
        const n = await this.segmentEvent(program, event as any, now);
        if (n === null) continue;
        courses++;
        add(n);
      } catch (error) {
        this.logger.warn(
          `Gen.ON: segmentación del curso ${String(event._id)} falló: ${(error as Error).message}`,
        );
      }
    }
    try {
      add(await this.segmentWithoutCourse(program, events as any[], now));
    } catch (error) {
      this.logger.warn(
        `Gen.ON: segmentación de miembros sin curso falló: ${(error as Error).message}`,
      );
    }
    await this.reactivateOptedIn(program);
    await this.refreshFocus(program, now);
    return { courses, counts };
  }

  /**
   * Curso foco (programas con `focus_latest_course`): de las inscripciones
   * de cada persona solo la de su curso más reciente queda con focus y se
   * despacha; las demás siguen segmentadas (métricas, disparadores del
   * curso) pero sin secuencia. La que gana el foco sin haber recibido aún
   * ningún toque empieza su secuencia hoy; la que ya llevaba toques sigue
   * desde donde iba. Sin la opción, todas son foco.
   *
   * `userIds`: solo estas personas (resegmentación parcial).
   */
  async refreshFocus(program: GenOnProgram, now: Date, userIds?: Iterable<string>) {
    const programId = String(program._id);
    const ids = userIds ? [...new Set(userIds)] : null;
    if (ids && !ids.length) return 0;
    if (!program.focus_latest_course) {
      if (ids) return 0;
      const res = await this.enrollmentModel
        .updateMany({ program_id: programId, focus: false }, { $set: { focus: true } })
        .exec();
      return res?.modifiedCount || 0;
    }
    const rows = await this.enrollmentModel
      .find({ program_id: programId, test: false, ...(ids ? { user_id: { $in: ids } } : {}) })
      .select(
        'user_id event_id segment segment_since last_step_key last_step_day slot paused exited without_course last_activity_at enrolled_at focus',
      )
      .lean()
      .exec();
    const focus = focusIds(rows as any[]);
    const ops: any[] = [];
    for (const r of rows as any[]) {
      const want = focus.has(String(r._id));
      if (want === (r.focus !== false)) continue;
      const set: Record<string, any> = { focus: want };
      if (want && !r.exited && !r.paused && r.slot && FLOW_SEGMENTS.includes(r.segment)) {
        if (!r.last_step_key) set.segment_since = now;
        Object.assign(
          set,
          this.schedule(program, { ...r, ...set }, r.slot, now, RESCHEDULE_GRACE_MS),
        );
      }
      ops.push({ updateOne: { filter: { _id: r._id }, update: { $set: set } } });
    }
    await this.bulkWrite(ops);
    return ops.length;
  }

  /** Filtro de las inscripciones cuya secuencia se despacha. */
  focusFilter(program: GenOnProgram): Record<string, any> {
    return program.focus_latest_course ? { focus: { $ne: false } } : {};
  }

  private async segmentEvent(
    program: GenOnProgram,
    event: { _id: any; name?: string; organizer_id: any },
    now: Date,
    /** Solo estas personas (las estadísticas del curso siguen siendo de todos) */
    onlyUsers?: Set<string>,
  ): Promise<Record<string, number> | null> {
    const eventId = String(event._id);
    const orgId = String(event.organizer_id);
    const { rows } = await this.snapshots.computeEvent(event, orgId, now);
    if (!rows.length) return null;
    const course = await this.context.loadCourse(eventId);
    if (!course) return null;
    const progressByUser = new Map(
      rows.map((r) => [r.user_id, r.course_progress]),
    );
    const stats = await this.context.loadStats(course, progressByUser, now);

    const existing = new Map(
      (
        await this.enrollmentModel
          .find({ program_id: String(program._id), event_id: eventId, test: false })
          .exec()
      ).map((e) => [e.user_id, e]),
    );

    // Solo miembros de la organización: si el curso es público, quien lo abre
    // desde otra organización queda inscrito sin ser miembro
    const members = await this.memberIds(
      orgId,
      rows.map((r) => r.user_id).filter((id) => !onlyUsers || onlyUsers.has(id)),
    );
    const outsiders: string[] = [];

    const counts: Record<string, number> = {};
    const ops: any[] = [];
    for (const row of rows) {
      if (onlyUsers && !onlyUsers.has(row.user_id)) continue;
      if (!members.has(row.user_id)) {
        outsiders.push(row.user_id);
        continue;
      }
      const { segment, op } = this.enrollmentOp(
        program,
        { eventId, orgId },
        {
          user_id: row.user_id,
          progress: row.course_progress,
          completed: stats.completedByUser.get(row.user_id)?.size || 0,
          enrolled_at: row.enrolled_at,
          last_activity_at: row.last_activity_at,
        },
        existing.get(row.user_id),
        now,
        false,
      );
      counts[segment] = (counts[segment] || 0) + 1;
      ops.push(op);
    }
    await this.bulkWrite(ops);
    // Quien entró antes de este filtro (o perdió la membresía) sale del programa
    if (outsiders.length) {
      await this.enrollmentModel
        .deleteMany({
          program_id: String(program._id),
          event_id: eventId,
          user_id: { $in: outsiders },
          test: false,
        })
        .exec();
    }
    return counts;
  }

  /**
   * Cursos de entrada de quienes aún no abren ninguno: el elegido en el
   * programa o, si no hay, uno por organización (el primero de los cursos
   * elegidos o, si el programa toma todos, el más antiguo).
   */
  entryEvents<T extends { _id: any; organizer_id: any }>(program: GenOnProgram, events: T[]): T[] {
    if (program.entry_event_id) {
      const entry = events.find((e) => String(e._id) === program.entry_event_id);
      return entry ? [entry] : [];
    }
    const order = (program.event_ids || []).map(String);
    const rank = (e: T) => {
      const i = order.indexOf(String(e._id));
      return i === -1 ? order.length : i;
    };
    const byOrg = new Map<string, T>();
    for (const e of events) {
      const orgId = String(e.organizer_id);
      const prev = byOrg.get(orgId);
      if (
        !prev ||
        rank(e) < rank(prev) ||
        (rank(e) === rank(prev) && String(e._id) < String(prev._id))
      ) {
        byOrg.set(orgId, e);
      }
    }
    return [...byOrg.values()];
  }

  /**
   * Miembros de la organización que aún no abren ningún curso del programa:
   * entran a su curso de entrada (ver entryEvents) con avance 0, en espera
   * los primeros días desde que se unieron a la organización y luego en
   * abandono. Al abrir un curso del programa siguen con su inscripción normal
   * (esta se borra o, si abrió el de entrada, pasa a ser la normal).
   */
  private async segmentWithoutCourse(
    program: GenOnProgram,
    events: { _id: any; organizer_id: any }[],
    now: Date,
  ): Promise<Record<string, number>> {
    const programId = String(program._id);
    const removeStale = (filter: Record<string, any>) =>
      this.enrollmentModel
        .deleteMany({ program_id: programId, test: false, without_course: true, ...filter })
        .exec();
    const entries = this.entryEvents(program, events);
    if (!entries.length) {
      await removeStale({});
      return {};
    }
    const counts: Record<string, number> = {};
    const kept: { event_id: string; user_id: { $in: string[] } }[] = [];
    for (const entry of entries) {
      const { counts: n, userIds } = await this.segmentEntry(program, entry, events, now);
      for (const [k, v] of Object.entries(n)) counts[k] = (counts[k] || 0) + v;
      kept.push({ event_id: String(entry._id), user_id: { $in: userIds } });
    }
    // Abrió un curso del programa, dejó la organización o cambió el curso de entrada
    await removeStale({ $nor: kept });
    return counts;
  }

  /** Inscribe en este curso de entrada a los miembros de su organización sin curso. */
  private async segmentEntry(
    program: GenOnProgram,
    entry: { _id: any; organizer_id: any },
    events: { _id: any; organizer_id: any }[],
    now: Date,
  ): Promise<{ counts: Record<string, number>; userIds: string[] }> {
    const programId = String(program._id);
    const eventId = String(entry._id);
    const orgId = String(entry.organizer_id);
    const [memberships, opened] = await Promise.all([
      this.organizationUserModel.collection
        .find(
          { organization_id: { $in: idVariants(orgId) }, rol_id: { $nin: ADMIN_ROLES } },
          { projection: { user_id: 1, created_at: 1, createdAt: 1 } },
        )
        .toArray(),
      this.organizationUserModel.db
        .collection('courseattendees')
        .distinct('user_id', { event_id: { $in: events.flatMap((e) => idVariants(e._id)) } }),
    ]);
    const openedIds = new Set(opened.map(String));
    // Llegada a la organización (la más antigua si hay membresías repetidas)
    const joined = new Map<string, Date | null>();
    for (const m of memberships as any[]) {
      const userId = m.user_id ? String(m.user_id) : '';
      if (!userId || openedIds.has(userId)) continue;
      const raw =
        m.created_at || m.createdAt || (m._id instanceof Types.ObjectId ? m._id.getTimestamp() : null);
      const at = raw ? new Date(raw) : null;
      const prev = joined.get(userId);
      if (prev === undefined || (at && (!prev || at < prev))) joined.set(userId, at);
    }

    const userIds = [...joined.keys()];
    const existing = new Map(
      (
        await this.enrollmentModel
          .find({ program_id: programId, event_id: eventId, user_id: { $in: userIds }, test: false })
          .exec()
      ).map((e) => [e.user_id, e]),
    );
    const counts: Record<string, number> = {};
    const ops = userIds.map((userId) => {
      const { segment, op } = this.enrollmentOp(
        program,
        { eventId, orgId },
        {
          user_id: userId,
          progress: 0,
          completed: 0,
          enrolled_at: joined.get(userId) ?? null,
          last_activity_at: null,
        },
        existing.get(userId),
        now,
        true,
      );
      counts[segment] = (counts[segment] || 0) + 1;
      return op;
    });
    await this.bulkWrite(ops);
    return { counts, userIds };
  }

  /** Segmento de una persona en un curso y la escritura de su inscripción. */
  private enrollmentOp(
    program: GenOnProgram,
    course: { eventId: string; orgId: string },
    row: {
      user_id: string;
      progress: number;
      completed: number;
      enrolled_at: Date | null;
      last_activity_at: Date | null;
    },
    e: GenOnEnrollment | undefined,
    now: Date,
    withoutCourse: boolean,
  ): { segment: GenOnSegment; op: any } {
    const segment = classifySegment(
      {
        progress: row.progress,
        completedActivities: row.completed,
        enrolledAt: row.enrolled_at,
        lastActivityAt: row.last_activity_at,
      },
      program.segments,
      now,
    );
    const base = {
      progress: row.progress,
      completed_activities: row.completed,
      last_activity_at: row.last_activity_at,
      enrolled_at: row.enrolled_at,
      without_course: withoutCourse,
    };
    // Si la franja ya no está en el programa, se sortea otra
    const slot =
      e?.slot && validSlots(program.send_slots).includes(e.slot)
        ? e.slot
        : slotFor(String(program._id), row.user_id, program.send_slots);
    let state: Record<string, any>;
    if (!e || e.segment !== segment) {
      // Entra a un segmento nuevo: la secuencia empieza de cero
      state = {
        segment,
        segment_since: now,
        last_step_key: null,
        last_step_day: null,
        paused: false,
        paused_at: null,
        awaiting_feedback: false,
        holdout: isHoldout(
          String(program._id),
          row.user_id,
          segment,
          program.holdout_percent?.[segment],
        ),
      };
    } else {
      state = {
        segment: e.segment,
        segment_since: e.segment_since,
        last_step_key: e.last_step_key,
        last_step_day: e.last_step_day,
        paused: e.paused,
      };
    }
    const exited = e?.exited || false;
    const schedule =
      !exited && !state.paused
        ? this.schedule(program, state as any, slot, now, RESCHEDULE_GRACE_MS)
        : { next_step_key: null, next_step_at: null };

    return {
      segment,
      op: {
        updateOne: {
          filter: {
            program_id: String(program._id),
            event_id: course.eventId,
            user_id: row.user_id,
            test: false,
          },
          update: {
            $set: { ...base, ...state, ...schedule, slot, segmented_at: now },
            $setOnInsert: { organization_id: course.orgId, exited: false },
          },
          upsert: true,
        },
      },
    };
  }

  private async bulkWrite(ops: any[]) {
    for (let i = 0; i < ops.length; i += 500) {
      await this.enrollmentModel.bulkWrite(ops.slice(i, i + 500), { ordered: false });
    }
  }

  /** De entre estos usuarios, los que tienen membresía en la organización. */
  private async memberIds(organizationId: string, userIds: string[]): Promise<Set<string>> {
    if (!userIds.length) return new Set();
    const rows = await this.organizationUserModel.collection
      .find(
        {
          organization_id: { $in: idVariants(organizationId) },
          user_id: { $in: userIds.flatMap(idVariants) },
        },
        { projection: { user_id: 1 } },
      )
      .toArray();
    return new Set(rows.map((r: any) => String(r.user_id)));
  }

  /** Próximo toque y su hora (null si el segmento no tiene secuencia o terminó). */
  private schedule(
    program: GenOnProgram,
    state: {
      segment: GenOnSegment;
      segment_since: Date;
      last_step_key: string | null;
      last_step_day: number | null;
    },
    slot: string,
    now: Date,
    graceMs = 0,
  ): { next_step_key: string | null; next_step_at: Date | null } {
    if (!FLOW_SEGMENTS.includes(state.segment as GenOnFlowSegment)) {
      return { next_step_key: null, next_step_at: null };
    }
    const step = nextStep(
      program.flows?.[state.segment as GenOnFlowSegment] || [],
      state.last_step_key,
      state.last_step_day,
    );
    if (!step) return { next_step_key: null, next_step_at: null };
    return {
      next_step_key: step.key,
      next_step_at: stepSendTime({
        segmentSince: new Date(state.segment_since),
        day: step.day,
        slot,
        timeZone: program.timezone,
        blockedWeekdays: program.blocked_weekdays,
        now: new Date(now.getTime() - graceMs),
      }),
    };
  }

  /**
   * Segmenta ya a todos los inscritos (botón "Actualizar grupos"): quien
   * cambió de grupo empieza la secuencia del nuevo, p. ej. al pasar de
   * abandono a activos. No envía nada, no reparte franjas ni variantes y no
   * cuenta como la segmentación del día (los disparadores diarios siguen
   * igual). Devuelve quiénes cambiaron de grupo.
   */
  async regroup(program: GenOnProgram, now: Date) {
    const current = () =>
      this.enrollmentModel
        .find({ program_id: String(program._id), test: false })
        .select('user_id event_id segment')
        .lean()
        .exec();
    const key = (e: { event_id: string; user_id: string }) => `${e.event_id}:${e.user_id}`;
    const before = new Map((await current()).map((e) => [key(e), e.segment]));
    const { counts } = await this.segment(program, now);
    const moved = (await current()).filter((e) => before.get(key(e)) !== e.segment);

    const ids = [...new Set(moved.map((e) => e.user_id))].filter((id) => Types.ObjectId.isValid(id));
    const users = ids.length
      ? await this.userModel.collection
          .find({ _id: { $in: ids.map((id) => new Types.ObjectId(id)) } }, { projection: { names: 1 } })
          .toArray()
      : [];
    const names = new Map(users.map((u: any) => [String(u._id), u.names || '']));
    return {
      counts,
      changed: moved.map((e) => ({
        user_id: e.user_id,
        event_id: e.event_id,
        name: names.get(e.user_id) || e.user_id,
        from: before.get(key(e)) || null,
        to: e.segment,
      })),
    };
  }

  /**
   * Reparte de nuevo a todos los inscritos por igual entre las franjas
   * actuales y borra las variantes asignadas (el próximo envío de cada toque
   * las vuelve a repartir). La hora del próximo toque se recalcula con la
   * franja nueva. Segmenta antes (no envía nada) para que también reparta a
   * quienes aún no tienen inscripción, p. ej. justo después de activar el
   * programa, que borra las de la simulación. No marca la segmentación del
   * día: la pasada diaria del cron (con sus disparadores) sigue igual.
   */
  async reassign(program: GenOnProgram, now: Date) {
    await this.segment(program, now);
    const all = await this.enrollmentModel
      .find({ program_id: String(program._id), test: false })
      .select(
        'user_id segment segment_since last_step_key last_step_day paused exited variant_picks',
      )
      .lean()
      .exec();
    const slots = spreadSlots(
      String(program._id),
      all.map((e) => e.user_id),
      program.send_slots,
    );

    const bySlot: Record<string, number> = {};
    let variantsCleared = 0;
    const ops = all.map((e) => {
      const slot = slots.get(e.user_id)!;
      bySlot[slot] = (bySlot[slot] || 0) + 1;
      if (Object.keys(e.variant_picks || {}).length) variantsCleared++;
      // Pausados y retirados conservan su estado; solo cambia la franja
      const schedule =
        !e.exited && !e.paused
          ? this.schedule(program, e as any, slot, now, RESCHEDULE_GRACE_MS)
          : {};
      return {
        updateOne: {
          filter: { _id: e._id },
          update: { $set: { slot, variant_picks: {}, ...schedule } },
        },
      };
    });
    await this.bulkWrite(ops);
    return {
      enrollments: all.length,
      people: slots.size,
      by_slot: bySlot,
      variants_cleared: variantsCleared,
    };
  }

  /** Quien respondió VOLVER (o reactivó WhatsApp) vuelve a su secuencia. */
  private async reactivateOptedIn(program: GenOnProgram) {
    const exited = await this.enrollmentModel
      .find({
        program_id: String(program._id),
        exited: true,
        exit_reason: 'opt_out',
        test: false,
      })
      .select('user_id organization_id')
      .lean()
      .exec();
    for (const e of exited) {
      const orgUser: any = await this.organizationUserModel.collection.findOne(
        {
          user_id: { $in: idVariants(e.user_id) },
          organization_id: { $in: idVariants(e.organization_id) },
        },
        { projection: { whatsapp_opt_out_at: 1 } },
      );
      if (orgUser && !orgUser.whatsapp_opt_out_at) {
        await this.enrollmentModel
          .updateOne(
            { _id: e._id },
            {
              $set: {
                exited: false,
                exit_reason: null,
                segment_since: new Date(),
                last_step_key: null,
                last_step_day: null,
                paused: false,
              },
            },
          )
          .exec();
      }
    }
  }

  // ───────────────────────── Despacho ─────────────────────────

  /**
   * Envía ya el próximo toque programado de cada persona, sin esperar su
   * franja (botón "Enviar ya lo programado"). Respeta tope, grupo de control,
   * consentimiento y el resto de reglas del despacho normal.
   */
  async dispatchAhead(program: GenOnProgram, now: Date, dryRun: boolean, budget: number) {
    await this.resegmentProgressed(program, now);
    return this.dispatch(program, now, dryRun, budget, undefined, true);
  }

  /**
   * Quien avanzó en el curso desde su última segmentación se segmenta ya,
   * aunque no tenga un toque pendiente (p. ej. en pausa tras el cierre, o
   * activo): si en abandono terminó una actividad, pasa a activos sin esperar
   * a la segmentación del día siguiente, y sus disparadores (módulo
   * terminado…) ya lo ven activo. resegmentMoved cubre lo mismo solo para
   * quienes tienen un toque por salir.
   */
  async resegmentProgressed(program: GenOnProgram, now: Date): Promise<number> {
    await this.enrollOpened(program, now);
    const enrollments = await this.enrollmentModel
      .find({ program_id: String(program._id), test: false, exited: false })
      .select('user_id event_id segmented_at')
      .lean()
      .exec();
    if (!enrollments.length) return 0;
    const startOfDay = zonedTime(localDate(now, program.timezone), '00:00', program.timezone);
    const sinceOf = (e: { segmented_at?: Date | null }) =>
      e.segmented_at ? new Date(e.segmented_at) : startOfDay;
    const progress = await this.progressEventModel.collection
      .find(
        {
          user_id: { $in: enrollments.map((e) => e.user_id) },
          event_id: { $in: [...new Set(enrollments.map((e) => e.event_id))] },
          at: { $gt: new Date(Math.min(...enrollments.map((e) => sinceOf(e).getTime()))) },
        },
        { projection: { user_id: 1, event_id: 1, at: 1 } },
      )
      .toArray();
    const byEvent = new Map<string, Set<string>>();
    for (const e of enrollments) {
      const moved = progress.some(
        (p: any) =>
          p.user_id === e.user_id && p.event_id === e.event_id && new Date(p.at) > sinceOf(e),
      );
      if (moved) byEvent.set(e.event_id, (byEvent.get(e.event_id) || new Set()).add(e.user_id));
    }
    let count = 0;
    for (const [eventId, users] of byEvent) {
      await this.resegmentPeople(program, eventId, users, now);
      count += users.size;
    }
    return count;
  }

  /**
   * Quien estaba sin curso y ya abrió uno del programa pasa ya a su
   * inscripción normal (sin esperar a la segmentación del día): así no le
   * llega el abandono del curso de entrada.
   */
  private async enrollOpened(program: GenOnProgram, now: Date) {
    const programId = String(program._id);
    const pending = await this.enrollmentModel
      .find({ program_id: programId, test: false, without_course: true })
      .select('user_id')
      .lean()
      .exec();
    if (!pending.length) return;
    const events = await this.programEvents(program);
    const attendees = await this.organizationUserModel.db
      .collection('courseattendees')
      .find(
        {
          user_id: { $in: pending.flatMap((e) => idVariants(e.user_id)) },
          event_id: { $in: events.flatMap((e: any) => idVariants(e._id)) },
        },
        { projection: { user_id: 1, event_id: 1 } },
      )
      .toArray();
    if (!attendees.length) return;
    const byEvent = new Map<string, Set<string>>();
    for (const a of attendees) {
      const eventId = String(a.event_id);
      byEvent.set(eventId, (byEvent.get(eventId) || new Set()).add(String(a.user_id)));
    }
    for (const [eventId, users] of byEvent) {
      await this.resegmentPeople(program, eventId, users, now);
    }
    // La del curso de entrada ya quedó como normal si abrió ese mismo
    await this.enrollmentModel
      .deleteMany({
        program_id: programId,
        test: false,
        without_course: true,
        user_id: { $in: attendees.map((a) => String(a.user_id)) },
      })
      .exec();
  }

  private async dispatch(
    program: GenOnProgram,
    now: Date,
    dryRun: boolean,
    budget: number,
    planUntil?: Date,
    ahead = false,
  ): Promise<DispatchOutcome[]> {
    const until = planUntil && planUntil > now ? planUntil : now;
    const due = await this.enrollmentModel
      .find({
        program_id: String(program._id),
        test: false,
        exited: false,
        paused: false,
        segment: { $in: FLOW_SEGMENTS },
        next_step_at: ahead ? { $ne: null } : { $ne: null, $lte: until },
        ...this.focusFilter(program),
      })
      .sort({ next_step_at: 1 })
      .limit(budget)
      .exec();

    const cache = new Map<string, CourseCache | null>();
    const counts: VariantCounts = new Map();
    const { due: still, outcomes } = await this.resegmentMoved(program, due, now);
    for (const e of still) {
      try {
        let entry = cache.get(e.event_id);
        if (entry === undefined) {
          entry = await this.loadCourseCache(program, e.event_id, now);
          cache.set(e.event_id, entry);
        }
        if (!entry) {
          outcomes.push(this.outcome(e, null, 'skipped', 'curso no encontrado'));
          continue;
        }
        // Lo planeado por adelantado queda registrado a la hora en que saldría
        // (al adelantarlo a mano, sale ahora)
        const at =
          !ahead && e.next_step_at && new Date(e.next_step_at) > now
            ? new Date(e.next_step_at)
            : now;
        outcomes.push(await this.dispatchOne(program, e, entry, counts, dryRun, at));
      } catch (error) {
        const reason = (error as Error).message;
        await this.retryTomorrow(program, e, now, reason);
        outcomes.push(this.outcome(e, e.next_step_key, 'error', reason));
      }
    }
    return outcomes;
  }

  /**
   * La segmentación es diaria: quien avanzó en el curso desde la última se
   * resegmenta antes de enviarle su toque. Si ya no está en el mismo segmento
   * (p. ej. en abandono y empezó el curso esta mañana), el toque no sale.
   */
  private async resegmentMoved(
    program: GenOnProgram,
    due: GenOnEnrollment[],
    now: Date,
  ): Promise<{ due: GenOnEnrollment[]; outcomes: DispatchOutcome[] }> {
    if (!due.length) return { due, outcomes: [] };
    // Inscripciones anteriores a segmented_at: se segmentaron hoy de madrugada
    const startOfDay = zonedTime(localDate(now, program.timezone), '00:00', program.timezone);
    const sinceOf = (e: GenOnEnrollment) =>
      e.segmented_at ? new Date(e.segmented_at) : startOfDay;
    const progress = await this.progressEventModel.collection
      .find(
        {
          user_id: { $in: due.map((e) => e.user_id) },
          event_id: { $in: [...new Set(due.map((e) => e.event_id))] },
          at: { $gt: new Date(Math.min(...due.map((e) => sinceOf(e).getTime()))) },
        },
        { projection: { user_id: 1, event_id: 1, at: 1 } },
      )
      .toArray();
    const moved = due.filter((e) =>
      progress.some(
        (p: any) =>
          p.user_id === e.user_id &&
          p.event_id === e.event_id &&
          new Date(p.at) > sinceOf(e),
      ),
    );
    if (!moved.length) return { due, outcomes: [] };

    const byEvent = new Map<string, Set<string>>();
    for (const e of moved) {
      byEvent.set(e.event_id, (byEvent.get(e.event_id) || new Set()).add(e.user_id));
    }
    for (const [eventId, users] of byEvent) {
      await this.resegmentPeople(program, eventId, users, now);
    }

    const fresh = new Map(
      (await this.enrollmentModel.find({ _id: { $in: moved.map((e) => e._id) } }).exec()).map(
        (e) => [String(e._id), e],
      ),
    );
    const movedIds = new Set(moved.map((e) => String(e._id)));
    const still: GenOnEnrollment[] = [];
    const outcomes: DispatchOutcome[] = [];
    for (const e of due) {
      const f = fresh.get(String(e._id));
      if (!movedIds.has(String(e._id))) {
        still.push(e);
      } else if (!f) {
        // La segmentación borró su inscripción: ya no es miembro
        outcomes.push(
          this.outcome(e, e.next_step_key, 'skipped', 'no es miembro de la organización'),
        );
      } else if (program.focus_latest_course && f.focus === false) {
        outcomes.push(
          this.outcome(e, e.next_step_key, 'skipped', 'otro curso es ahora el más reciente'),
        );
      } else if (f.segment === e.segment) {
        still.push(f);
      } else {
        outcomes.push(
          this.outcome(e, e.next_step_key, 'skipped', `avanzó en el curso: pasó a ${f.segment}`),
        );
      }
    }
    return { due: still, outcomes };
  }

  /** Segmenta ya a estas personas de un curso (crea su inscripción si no la tienen). */
  async resegmentPeople(
    program: GenOnProgram,
    eventId: string,
    userIds: Set<string>,
    now: Date,
  ) {
    if (!Types.ObjectId.isValid(eventId)) return;
    const event = await this.eventModel.collection.findOne(
      { _id: new Types.ObjectId(eventId) },
      { projection: { name: 1, organizer_id: 1 } },
    );
    if (event) await this.segmentEvent(program, event as any, now, userIds);
    // Avanzar o abrir un curso puede volverlo el más reciente
    await this.refreshFocus(program, now, userIds);
  }

  async loadCourseCache(
    program: GenOnProgram,
    eventId: string,
    now: Date,
  ): Promise<CourseCache | null> {
    const course = await this.context.loadCourse(eventId);
    if (!course) return null;
    // El avance de cada inscrito sale de la última segmentación
    const all = await this.enrollmentModel
      .find({ program_id: String(program._id), event_id: eventId, test: false })
      .select('user_id progress')
      .lean()
      .exec();
    const progressByUser = new Map(all.map((e) => [e.user_id, e.progress || 0]));
    const stats = await this.context.loadStats(course, progressByUser, now);
    return { course, stats };
  }

  private async dispatchOne(
    program: GenOnProgram,
    e: GenOnEnrollment,
    { course, stats }: CourseCache,
    counts: VariantCounts,
    dryRun: boolean,
    now: Date,
  ): Promise<DispatchOutcome> {
    const segment = e.segment as GenOnFlowSegment;
    const steps = program.flows?.[segment] || [];
    const step =
      orderedSteps(steps).find((s) => s.key === e.next_step_key) ||
      nextStep(steps, e.last_step_key, e.last_step_day);
    if (!step) {
      await this.pause(e, now);
      return this.outcome(e, null, 'skipped', 'secuencia terminada');
    }

    const person = await this.resolvePerson(e.organization_id, e.user_id);
    if (!person.phone || !person.consent) {
      const reason = !person.phone ? 'sin teléfono' : 'sin consentimiento';
      await this.advance(program, e, step, now, reason);
      return this.outcome(e, step.key, 'skipped', reason);
    }

    const ctx = await this.withTestSocialData(
      course.organizationId,
      step,
      this.context.forPerson(
        program,
        course,
        stats,
        {
          userId: e.user_id,
          fullName: person.name,
          email: person.email,
          progress: e.progress,
        },
        segment,
      ),
      `${String(program._id)}:${e.user_id}:${step.key}`,
    );
    const variant = await this.assignVariant(program, e, step, ctx, counts);
    if (!variant) {
      await this.advance(program, e, step, now, 'dato social bajo el umbral');
      return this.outcome(e, step.key, 'skipped', 'dato social bajo el umbral');
    }
    if (step.mechanic === 'challenge_invite' && !ctx.challengeActivity) {
      const reason = 'sin actividad habilitada para reto con preguntas suficientes';
      await this.advance(program, e, step, now, reason);
      return this.outcome(e, step.key, 'skipped', reason);
    }

    const delivery = await this.deliverTemplate(program, e, person, {
      templateKey: variant.template_key,
      values: ctx.values,
      urlSuffix: ctx.urlSuffix,
      // Por día: si el tope lo frena hoy, mañana se intenta con otra clave
      dedupeKey: `genon:${String(e._id)}:${new Date(e.segment_since).getTime()}:${step.key}:${localDate(now, program.timezone)}`,
      segment,
      step: step.key,
      holdout: e.holdout,
      dryRun,
      at: now,
    });

    if (delivery.result === 'not_approved') {
      await this.retryTomorrow(program, e, now, delivery.reason!);
      return this.outcome(e, step.key, 'skipped', delivery.reason);
    }
    if (delivery.result === 'missing_data') {
      await this.advance(program, e, step, now, delivery.reason!);
      return this.outcome(e, step.key, 'skipped', delivery.reason);
    }
    if (delivery.result === 'capped') {
      await this.retryTomorrow(program, e, now, 'tope semanal');
      return this.outcome(e, step.key, 'capped');
    }
    await this.advance(program, e, step, now, null);
    return this.outcome(e, step.key, delivery.result);
  }

  /**
   * Envía (o simula) una plantilla a un inscrito: versión aprobada (o el
   * borrador en simulación), variables completas, bitácora con tope y grupo
   * de control, y payload de los botones. La usan la secuencia (segmentos 1
   * y 2) y los disparadores (segmento 3, examen, certificado).
   */
  async deliverTemplate(
    program: GenOnProgram,
    e: GenOnEnrollment,
    person: Person,
    params: {
      templateKey: string;
      values: Record<string, string | number | null>;
      urlSuffix: string;
      dedupeKey: string;
      segment: string;
      step: string;
      holdout: boolean;
      dryRun: boolean;
      /** Datos de los botones (p. ej. id del video del reto) */
      actionData?: Record<string, string>;
      /** Hora del registro (en simulación, la hora en que saldría) */
      at?: Date;
      /** Envío manual de un admin: sin tope semanal */
      manual?: boolean;
    },
  ): Promise<{
    result: DeliveryResult | 'not_approved' | 'missing_data';
    reason?: string;
  }> {
    const template = await this.templates.byKey(params.templateKey);
    const version = this.sendableVersion(template, params.dryRun);
    if (!version) {
      return {
        result: 'not_approved',
        reason: `plantilla "${params.templateKey}" sin aprobar en Meta`,
      };
    }
    const missing = version.variables.filter(
      (v) =>
        params.values[v] === null ||
        params.values[v] === undefined ||
        params.values[v] === '',
    );
    if (missing.length) {
      return { result: 'missing_data', reason: `faltan datos: ${missing.join(', ')}` };
    }

    await this.enrollmentModel
      .updateOne({ _id: e._id }, { $set: { phone_tail: phoneTail(person.phone) } })
      .exec();
    // Acceso directo en los enlaces (solo envíos reales); la bitácora guarda
    // el texto sin el token
    const access = await this.withAccess(program, e, params);
    const result = await this.engagementLog.deliver(
      {
        dedupeKey: params.dedupeKey,
        kind: 'genon',
        userId: e.user_id,
        organizationId: e.organization_id,
        eventId: e.event_id,
        template: version.meta_name,
        phone: person.phone,
        programId: String(program._id),
        segment: params.segment,
        step: params.step,
        progress: e.progress ?? null,
        completedActivities: e.completed_activities ?? null,
        text: renderText(version.body, params.values),
        weeklyCap: params.manual ? Number.MAX_SAFE_INTEGER : program.weekly_cap,
        holdout: params.holdout,
        dryRun: params.dryRun,
        at: params.at,
      },
      (ref) =>
        this.gateway.sendTemplateComponents({
          to: person.phone!,
          templateName: version.meta_name,
          languageCode: version.language,
          components: buildSendComponents({
            variables: version.variables,
            values: access.values,
            buttons: version.buttons,
            urlSuffix: this.engagementLog.withClickRef(access.urlSuffix, ref),
            payloadFor: (b) =>
              buttonPayload(String(e._id), b.action, params.actionData),
          }),
        }),
    );
    return { result };
  }

  /**
   * Valores y sufijo del botón con el acceso directo, si el programa lo tiene
   * activo y el mensaje sale de verdad (no en simulación). También en los
   * envíos de prueba: el admin ya puede copiar ese enlace desde el historial.
   */
  private async withAccess(
    program: GenOnProgram,
    e: Pick<GenOnEnrollment, 'user_id' | 'organization_id'>,
    params: { values: Record<string, string | number | null>; urlSuffix: string; dryRun: boolean },
    source = 'genon',
  ) {
    const plain = { values: params.values, urlSuffix: params.urlSuffix };
    if (!program.auto_login_links || params.dryRun || !this.authLinks) return plain;
    const token = await this.authLinks.create(e.user_id, e.organization_id, source);
    if (!token) return plain;
    const values: Record<string, string | number | null> = {};
    for (const [k, v] of Object.entries(params.values)) {
      values[k] = typeof v === 'string' ? this.authLinks.addToText(v, e.organization_id, token) : v;
    }
    return {
      values,
      urlSuffix: params.urlSuffix
        ? AuthLinksService.withToken(params.urlSuffix, token)
        : params.urlSuffix,
    };
  }

  private testOrgCache = new Map<string, { value: boolean; at: number }>();

  /** Organización de prueba (marcada con seed_tag), con caché de 5 minutos. */
  async isTestOrganization(organizationId: string): Promise<boolean> {
    const hit = this.testOrgCache.get(organizationId);
    if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.value;
    const org: any = Types.ObjectId.isValid(organizationId)
      ? await this.organizationModel.collection.findOne(
          { _id: new Types.ObjectId(organizationId) },
          { projection: { seed_tag: 1 } },
        )
      : null;
    const value = Boolean(org?.seed_tag);
    this.testOrgCache.set(organizationId, { value, at: Date.now() });
    return value;
  }

  /**
   * En organizaciones de prueba el toque social no se omite por dato bajo:
   * si ninguna variante cumple, se inventan los datos sociales (apenas por
   * encima del mínimo) para poder ver y probar el mensaje. En organizaciones
   * reales no cambia nada.
   */
  async withTestSocialData(
    organizationId: string,
    step: GenOnStep,
    ctx: PersonContext,
    seed: string,
  ): Promise<PersonContext> {
    if (!step.variants?.length || this.eligibleVariants(step, ctx).length) return ctx;
    if (!(await this.isTestOrganization(organizationId))) return ctx;
    return inventSocialData(step, ctx, seed);
  }

  /** Variantes cuyas condiciones se cumplen todas (ninguna = se omite). */
  eligibleVariants(step: GenOnStep, ctx: PersonContext): GenOnVariant[] {
    return (step.variants || []).filter((v) =>
      (v.conditions || []).every(
        (c) => (ctx.metrics[c.metric] ?? 0) >= Number(c.min),
      ),
    );
  }

  /**
   * Variante que recibiría la persona, sin guardar nada (vista previa y
   * pruebas): la que ya tiene asignada si sigue cumpliendo; si no, la de su
   * sorteo.
   */
  chooseVariant(
    program: GenOnProgram,
    step: GenOnStep,
    ctx: PersonContext,
    userId: string,
    picks?: GenOnEnrollment['variant_picks'] | null,
  ): GenOnVariant | null {
    const eligible = this.eligibleVariants(step, ctx);
    const stored = picks?.[pickKey(step.key)]?.template_key;
    return (
      eligible.find((v) => v.template_key === stored) ||
      pickVariant(eligible, `${String(program._id)}:${userId}:${step.key}`)
    );
  }

  /**
   * Asigna la variante del toque y la guarda. Si la persona puede recibir
   * varias, le toca la menos asignada en el programa (dentro de su grupo:
   * control o no), así quedan repartidas por igual; la conserva mientras
   * siga cumpliendo sus condiciones.
   */
  private async assignVariant(
    program: GenOnProgram,
    e: GenOnEnrollment,
    step: GenOnStep,
    ctx: PersonContext,
    counts: VariantCounts,
  ): Promise<GenOnVariant | null> {
    const eligible = this.eligibleVariants(step, ctx);
    const key = pickKey(step.key);
    const stored = e.variant_picks?.[key];
    const kept = eligible.find((v) => v.template_key === stored?.template_key);
    if (kept) return kept;

    const free = eligible.length > 1;
    const countKey = `${step.key}:${e.holdout ? 'control' : 'envio'}`;
    let tally = counts.get(countKey);
    if (free && !tally) {
      tally = await this.variantCounts(program, key, e.holdout);
      counts.set(countKey, tally);
    }
    const variant = pickVariant(
      eligible,
      `${String(program._id)}:${e.user_id}:${step.key}`,
      tally,
    );
    if (!variant) return null;

    // La asignación anterior (ya no cumple) deja de contar
    if (tally && stored?.free) {
      tally[stored.template_key] = Math.max(0, (tally[stored.template_key] || 0) - 1);
    }
    if (tally && free) {
      tally[variant.template_key] = (tally[variant.template_key] || 0) + 1;
    }
    await this.enrollmentModel
      .updateOne(
        { _id: e._id },
        {
          $set: {
            [`variant_picks.${key}`]: {
              template_key: variant.template_key,
              free,
              at: new Date(),
            },
          },
        },
      )
      .exec();
    return variant;
  }

  /** Variantes ya asignadas a la persona (su inscripción real, no la de prueba). */
  private async storedPicks(program: GenOnProgram, eventId: string, userId: string) {
    const e = await this.enrollmentModel
      .findOne({ program_id: String(program._id), event_id: eventId, user_id: userId, test: false })
      .select('variant_picks')
      .lean()
      .exec();
    return e?.variant_picks || null;
  }

  /** Asignaciones libres de cada variante de un toque en el programa. */
  private async variantCounts(
    program: GenOnProgram,
    key: string,
    holdout: boolean,
  ): Promise<Record<string, number>> {
    const path = `variant_picks.${key}`;
    const rows = await this.enrollmentModel
      .aggregate([
        {
          $match: {
            program_id: String(program._id),
            test: false,
            holdout: holdout ? true : { $ne: true },
            [`${path}.free`]: true,
          },
        },
        { $group: { _id: `$${path}.template_key`, n: { $sum: 1 } } },
      ])
      .exec();
    return Object.fromEntries(rows.map((r: any) => [String(r._id), r.n]));
  }

  /**
   * Versión de la plantilla que se puede enviar: la aprobada. En simulación
   * se acepta el borrador, para ver el plan antes de aprobar en Meta.
   */
  sendableVersion(template: GenOnTemplate | null, allowDraft: boolean) {
    if (!template) return null;
    if (template.approved) return template.approved;
    if (!allowDraft) return null;
    return {
      meta_name: template.meta_name || `genon_${template.key}_borrador`,
      language: template.language,
      body: template.body,
      variables: extractVariables(template.body),
      buttons: template.buttons,
      version: template.version,
      approved_at: null as any,
    };
  }

  /** Pasa al siguiente toque (o a pausa si era el cierre o el último). */
  private async advance(
    program: GenOnProgram,
    e: GenOnEnrollment,
    step: GenOnStep,
    now: Date,
    reason: string | null,
  ) {
    const state = {
      segment: e.segment,
      segment_since: e.segment_since,
      last_step_key: step.key,
      last_step_day: step.day,
    };
    const next =
      step.mechanic === 'closing'
        ? { next_step_key: null, next_step_at: null }
        : this.schedule(program, state, e.slot || '12:00', now);
    const paused = !next.next_step_key;
    await this.enrollmentModel
      .updateOne(
        { _id: e._id },
        {
          $set: {
            last_step_key: step.key,
            last_step_day: step.day,
            ...next,
            paused,
            paused_at: paused ? now : null,
            last_touch_at: now,
            last_error: reason,
          },
        },
      )
      .exec();
  }

  private async pause(e: GenOnEnrollment, now: Date) {
    await this.enrollmentModel
      .updateOne(
        { _id: e._id },
        { $set: { paused: true, paused_at: now, next_step_at: null, next_step_key: null } },
      )
      .exec();
  }

  /** El mismo toque, en la franja del siguiente día permitido. */
  private async retryTomorrow(
    program: GenOnProgram,
    e: GenOnEnrollment,
    now: Date,
    reason: string,
  ) {
    const at = stepSendTime({
      segmentSince: new Date(now.getTime() + DAY_MS),
      day: 0,
      slot: e.slot || '12:00',
      timeZone: program.timezone,
      blockedWeekdays: program.blocked_weekdays,
      now,
    });
    await this.enrollmentModel
      .updateOne(
        { _id: e._id },
        { $set: { next_step_at: at, last_error: reason } },
      )
      .exec();
  }

  private outcome(
    e: GenOnEnrollment,
    step: string | null,
    result: DispatchOutcome['result'],
    reason?: string,
  ): DispatchOutcome {
    return {
      enrollment_id: String(e._id),
      user_id: e.user_id,
      event_id: e.event_id,
      segment: e.segment,
      step,
      result,
      ...(reason ? { reason } : {}),
    };
  }

  // ───────────────────────── Personas ─────────────────────────

  async resolvePerson(organizationId: string, userId: string): Promise<Person> {
    const [orgUser, user, organization]: any[] = await Promise.all([
      this.organizationUserModel.collection.findOne({
        user_id: { $in: idVariants(userId) },
        organization_id: { $in: idVariants(organizationId) },
      }),
      Types.ObjectId.isValid(userId)
        ? this.userModel.collection.findOne(
            { _id: new Types.ObjectId(userId) },
            { projection: { names: 1, email: 1, phone: 1 } },
          )
        : null,
      Types.ObjectId.isValid(organizationId)
        ? this.organizationModel.collection.findOne(
            { _id: new Types.ObjectId(organizationId) },
            { projection: { whatsapp_consent_property: 1 } },
          )
        : null,
    ]);
    return {
      userId,
      name: resolveName(orgUser, user),
      email: resolveEmail(orgUser, user) || '',
      phone: resolvePhone(orgUser, user),
      consent: hasWhatsappConsent(orgUser, organization?.whatsapp_consent_property),
    };
  }

  // ───────────────────────── Seguimiento ─────────────────────────

  /**
   * Inscritos del programa con su estado en el flujo y su nombre, por
   * páginas (`page` desde 1; `limit` = tamaño de página, hasta 2000).
   */
  async listEnrollments(
    program: GenOnProgram,
    filter: { segment?: string; eventId?: string; limit?: number; page?: number },
  ) {
    const query: Record<string, any> = {
      program_id: String(program._id),
      test: false,
    };
    if (filter.segment) query.segment = filter.segment;
    if (filter.eventId) query.event_id = filter.eventId;
    const pageSize = Math.min(Math.max(Math.floor(filter.limit || 300), 1), 2000);
    const page = Math.max(Math.floor(filter.page || 1), 1);
    const [rows, total, bySegment, recovery] = await Promise.all([
      this.enrollmentModel
        .find(query)
        // _id desempata: el orden es estable entre páginas
        .sort({ next_step_at: 1, updated_at: -1, _id: 1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .lean()
        .exec(),
      this.enrollmentModel.countDocuments(query).exec(),
      this.enrollmentModel.aggregate([
        {
          $match: {
            program_id: String(program._id),
            test: false,
            ...(filter.eventId ? { event_id: filter.eventId } : {}),
          },
        },
        {
          $group: {
            _id: '$segment',
            total: { $sum: 1 },
            holdout: { $sum: { $cond: ['$holdout', 1, 0] } },
            paused: { $sum: { $cond: ['$paused', 1, 0] } },
            exited: { $sum: { $cond: ['$exited', 1, 0] } },
          },
        },
      ]),
      this.recoveryBySegment(program, filter.eventId),
    ]);
    // Un segmento sin inscritos hoy (p. ej. todos se recuperaron) también se muestra
    for (const segment of Object.keys(recovery)) {
      if (!bySegment.some((s) => s._id === segment)) {
        bySegment.push({ _id: segment, total: 0, holdout: 0, paused: 0, exited: 0 });
      }
    }

    const userIds = [...new Set(rows.map((r) => r.user_id))];
    const objectIds = userIds
      .filter((id) => Types.ObjectId.isValid(id))
      .map((id) => new Types.ObjectId(id));
    const [orgUsers, users, events] = await Promise.all([
      this.organizationUserModel.collection
        .find(
          { user_id: { $in: [...userIds, ...objectIds] } },
          { projection: { user_id: 1, organization_id: 1, properties: 1 } },
        )
        .toArray(),
      this.userModel.collection
        .find({ _id: { $in: objectIds } }, { projection: { names: 1, email: 1 } })
        .toArray(),
      this.eventModel.collection
        .find(
          {
            _id: {
              $in: [...new Set(rows.map((r) => r.event_id))]
                .filter((id) => Types.ObjectId.isValid(id))
                .map((id) => new Types.ObjectId(id)),
            },
          },
          { projection: { name: 1 } },
        )
        .toArray(),
    ]);
    const orgUserByKey = new Map(
      orgUsers.map((o: any) => [`${String(o.user_id)}:${String(o.organization_id)}`, o]),
    );
    const userById = new Map(users.map((u: any) => [String(u._id), u]));
    const eventName = new Map(events.map((e: any) => [String(e._id), e.name]));

    return {
      total,
      page,
      page_size: pageSize,
      by_segment: bySegment.map((s) => ({
        segment: s._id,
        total: s.total,
        holdout: s.holdout,
        paused: s.paused,
        exited: s.exited,
        // Solo en abandono e inactivos: quiénes de su secuencia se recuperaron
        recovery: recovery[s._id] || null,
      })),
      rows: rows.map((r) => {
        const orgUser = orgUserByKey.get(`${r.user_id}:${r.organization_id}`) || null;
        const user = userById.get(r.user_id) || null;
        return {
          _id: String(r._id),
          user_id: r.user_id,
          name: resolveName(orgUser, user),
          email: resolveEmail(orgUser, user) || '',
          event_id: r.event_id,
          event_name: eventName.get(r.event_id) || '',
          segment: r.segment,
          segment_since: r.segment_since,
          progress: r.progress,
          completed_activities: r.completed_activities,
          last_activity_at: r.last_activity_at,
          holdout: r.holdout,
          without_course: r.without_course || false,
          focus: r.focus !== false,
          slot: r.slot,
          last_step_key: r.last_step_key,
          next_step_key: r.next_step_key,
          next_step_at: r.next_step_at,
          paused: r.paused,
          exited: r.exited,
          exit_reason: r.exit_reason,
          abandon_reason: r.abandon_reason,
          last_error: r.last_error,
          challenges: r.challenges || [],
          streak: r.streak || null,
          queue: (r.queue || []).map((q) => ({
            key: q.key,
            due_at: q.due_at,
            expires_at: q.expires_at,
          })),
        };
      }),
    };
  }

  /**
   * Por segmento con secuencia (abandono, inactivos): de quienes entraron a
   * ella, con mensaje o en el grupo de control, cuántos están hoy en activos
   * o egresados.
   */
  private async recoveryBySegment(program: GenOnProgram, eventId?: string) {
    const steps = Object.values(program.flows || {}).flatMap((s) => (s || []).map((x) => x.key));
    const recipients = await this.engagementLog.genonFlowRecipients(
      String(program._id),
      program.organization_ids,
      steps,
      eventId,
    );
    if (!recipients.length) return {};
    const enrollments = await this.enrollmentModel
      .find({
        program_id: String(program._id),
        test: false,
        user_id: { $in: [...new Set(recipients.map((r) => r.user_id))] },
      })
      .select('user_id event_id segment segment_since')
      .lean()
      .exec();
    return segmentRecovery(recipients, enrollments);
  }

  /** Actividades de un curso del programa, con lo necesario para configurar retos. */
  async courseDetail(program: GenOnProgram, eventId: string) {
    const course = await this.context.loadCourse(eventId);
    if (!course || !program.organization_ids.includes(course.organizationId)) {
      throw new NotFoundException('El curso no pertenece al programa');
    }
    const config = program.courses?.[eventId];
    const enabled = new Set(config?.challenge_activity_ids || []);
    const skippable = new Set(config?.skippable_activity_ids || []);
    return {
      event_id: eventId,
      event_name: course.eventName,
      num_questions: program.challenge?.num_questions || 3,
      activities: course.activities.map((a, i) => ({
        id: a.id,
        order: i + 1,
        name: a.name,
        module_name: a.module_name,
        challenge_questions: course.questions.get(a.id)?.eligible || 0,
        topic: course.questions.get(a.id)?.topic || null,
        video_minutes: a.video_seconds ? Math.round(a.video_seconds / 60) : null,
        minutes: config?.activity_minutes?.[a.id] ?? null,
        challenge_enabled: enabled.has(a.id),
        skippable: skippable.has(a.id),
      })),
    };
  }

  // ───────────────────────── Pruebas ─────────────────────────

  /**
   * Cómo ve el motor a un usuario en un curso: su segmento hoy, si está en el
   * grupo de control, el próximo toque y cuándo saldría, y las variables.
   */
  async simulate(program: GenOnProgram, userId: string, eventId: string) {
    const now = new Date();
    const { course, stats, row } = await this.loadForUser(program, userId, eventId, now);
    const completed = stats.completedByUser.get(userId)?.size || 0;
    const segment = classifySegment(
      {
        progress: row.course_progress,
        completedActivities: completed,
        enrolledAt: row.enrolled_at,
        lastActivityAt: row.last_activity_at,
      },
      program.segments,
      now,
    );
    const enrollment = await this.enrollmentModel
      .findOne({ program_id: String(program._id), event_id: eventId, user_id: userId, test: false })
      .lean()
      .exec();
    const slot = enrollment?.slot || slotFor(String(program._id), userId, program.send_slots);
    const sameSegment = enrollment?.segment === segment;
    const state = {
      segment,
      segment_since: sameSegment ? enrollment!.segment_since : now,
      last_step_key: sameSegment ? enrollment!.last_step_key : null,
      last_step_day: sameSegment ? enrollment!.last_step_day : null,
    };
    const schedule =
      sameSegment && (enrollment!.paused || enrollment!.exited)
        ? { next_step_key: null, next_step_at: null }
        : this.schedule(program, state, slot, now);
    const person = await this.resolvePerson(course.organizationId, userId);
    const ctx = this.context.forPerson(
      program,
      course,
      stats,
      { userId, fullName: person.name, email: person.email, progress: row.course_progress },
      segment,
    );
    return {
      segment,
      holdout: isHoldout(String(program._id), userId, segment, program.holdout_percent?.[segment]),
      slot,
      progress: row.course_progress,
      completed_activities: completed,
      last_activity_at: row.last_activity_at,
      enrolled_at: row.enrolled_at,
      contact: {
        name: person.name,
        has_phone: Boolean(person.phone),
        consent: person.consent,
      },
      enrollment: enrollment
        ? {
            segment: enrollment.segment,
            last_step_key: enrollment.last_step_key,
            next_step_key: enrollment.next_step_key,
            next_step_at: enrollment.next_step_at,
            paused: enrollment.paused,
            exited: enrollment.exited,
            exit_reason: enrollment.exit_reason,
            last_error: enrollment.last_error,
          }
        : null,
      next_step: schedule,
      challenge_activity: ctx.challengeActivity?.name ?? null,
      values: ctx.values,
      metrics: ctx.metrics,
    };
  }

  /**
   * Texto de un toque con los datos reales del usuario: la variante que se
   * elegiría (o la indicada) y las variables que faltan.
   */
  async preview(
    program: GenOnProgram,
    userId: string,
    eventId: string,
    stepKey: string,
    variantIndex?: number,
  ) {
    const { step, segment } = this.findStep(program, stepKey);
    const now = new Date();
    const { course, stats, row } = await this.loadForUser(program, userId, eventId, now);
    const person = await this.resolvePerson(course.organizationId, userId);
    const ctx = await this.withTestSocialData(
      course.organizationId,
      step,
      this.context.forPerson(
        program,
        course,
        stats,
        { userId, fullName: person.name, email: person.email, progress: row.course_progress },
        segment,
      ),
      `${String(program._id)}:${userId}:${step.key}`,
    );
    const picks = await this.storedPicks(program, eventId, userId);
    const chosen = this.chooseVariant(program, step, ctx, userId, picks);
    const variant =
      variantIndex !== undefined && step.variants[variantIndex]
        ? step.variants[variantIndex]
        : chosen;
    if (!variant) {
      return {
        step: step.key,
        skipped: true,
        reason: 'Ninguna variante cumple sus condiciones: este toque se omitiría.',
        metrics: ctx.metrics,
      };
    }
    if (step.mechanic === 'challenge_invite' && !ctx.challengeActivity) {
      return {
        step: step.key,
        skipped: true,
        reason: NO_CHALLENGE_REASON,
        metrics: ctx.metrics,
      };
    }
    const template = await this.templates.byKey(variant.template_key);
    if (!template) throw new NotFoundException(`No existe la plantilla "${variant.template_key}"`);
    const body = template.approved?.body || template.body;
    const buttons = template.approved?.buttons || template.buttons;
    const missing = extractVariables(body).filter(
      (v) => ctx.values[v] === null || ctx.values[v] === undefined || ctx.values[v] === '',
    );
    return {
      step: step.key,
      skipped: false,
      variant: step.variants.indexOf(variant),
      chosen_variant: chosen ? step.variants.indexOf(chosen) : null,
      template_key: template.key,
      template_status: template.meta_status,
      approved: Boolean(template.approved),
      text: renderText(body, ctx.values),
      buttons: buttons.map((b) => b.text),
      missing,
      metrics: ctx.metrics,
    };
  }

  /**
   * Envía un toque a un teléfono de prueba con los datos reales del usuario.
   * La conversación (botones, reto) sigue en ese teléfono con una inscripción
   * de prueba: no marca actividades ni cuenta en las métricas.
   */
  async sendTest(
    program: GenOnProgram,
    userId: string,
    eventId: string,
    stepKey: string,
    to: string,
  ) {
    const phone = to;
    const { step, segment } = this.findStep(program, stepKey);
    const now = new Date();
    const { course, stats, row } = await this.loadForUser(program, userId, eventId, now);
    const person = await this.resolvePerson(course.organizationId, userId);
    const ctx = await this.withTestSocialData(
      course.organizationId,
      step,
      this.context.forPerson(
        program,
        course,
        stats,
        { userId, fullName: person.name, email: person.email, progress: row.course_progress },
        segment,
      ),
      `${String(program._id)}:${userId}:${step.key}`,
    );
    if (step.mechanic === 'challenge_invite' && !ctx.challengeActivity) {
      throw new BadRequestException(NO_CHALLENGE_REASON);
    }
    const picks = await this.storedPicks(program, eventId, userId);
    const variant =
      this.chooseVariant(program, step, ctx, userId, picks) || step.variants[0];
    return this.sendTestTemplate(program, {
      userId,
      eventId,
      organizationId: course.organizationId,
      segment,
      progress: row.course_progress,
      lastStepKey: step.key,
      lastStepDay: step.day,
      templateKey: variant.template_key,
      values: ctx.values,
      urlSuffix: ctx.urlSuffix,
      to: phone,
    });
  }

  /**
   * Envía de verdad un toque de la secuencia a la persona (botón "Enviar a la
   * persona" de Pruebas). Si el toque es de su segmento actual, su secuencia
   * avanza a él, como en un envío normal.
   */
  async sendRealStep(program: GenOnProgram, userId: string, eventId: string, stepKey: string) {
    const { step, segment } = this.findStep(program, stepKey);
    const now = new Date();
    const { course, stats, row } = await this.loadForUser(program, userId, eventId, now);
    const person = await this.resolvePerson(course.organizationId, userId);
    const ctx = await this.withTestSocialData(
      course.organizationId,
      step,
      this.context.forPerson(
        program,
        course,
        stats,
        { userId, fullName: person.name, email: person.email, progress: row.course_progress },
        segment,
      ),
      `${String(program._id)}:${userId}:${step.key}`,
    );
    if (step.mechanic === 'challenge_invite' && !ctx.challengeActivity) {
      throw new BadRequestException(NO_CHALLENGE_REASON);
    }
    const picks = await this.storedPicks(program, eventId, userId);
    const variant = this.chooseVariant(program, step, ctx, userId, picks) || step.variants[0];
    return this.sendRealTemplate(program, {
      userId,
      eventId,
      templateKey: variant.template_key,
      values: ctx.values,
      urlSuffix: ctx.urlSuffix,
      step: step.key,
      advance: { step, segment },
    });
  }

  /**
   * Envío real y manual a la persona con su inscripción y su teléfono: los
   * botones, el reto y las respuestas del chatbot usan sus datos reales y
   * queda en la bitácora. Se salta el tope semanal y el grupo de control
   * (lo pide un admin); respeta teléfono, consentimiento y baja.
   */
  async sendRealTemplate(
    program: GenOnProgram,
    params: {
      userId: string;
      eventId: string;
      templateKey: string;
      values: Record<string, string | number | null>;
      urlSuffix: string;
      /** Cómo aparece en la bitácora ("1.3", "certificado") */
      step: string;
      actionData?: Record<string, string>;
      /** Toque de la secuencia: avanza si es del segmento actual */
      advance?: { step: GenOnStep; segment: GenOnSegment };
    },
  ) {
    const now = new Date();
    const find = () =>
      this.enrollmentModel
        .findOne({
          program_id: String(program._id),
          event_id: params.eventId,
          user_id: params.userId,
          test: false,
        })
        .exec();
    let e = await find();
    if (!e) {
      // Aún no segmentada (p. ej. tras borrar su historial)
      await this.resegmentPeople(program, params.eventId, new Set([params.userId]), now);
      e = await find();
    }
    if (!e) throw new BadRequestException('La persona no está inscrita en el programa.');
    if (e.exited) {
      throw new BadRequestException('La persona salió del programa (pidió no recibir mensajes).');
    }
    const person = await this.resolvePerson(e.organization_id, e.user_id);
    if (!person.phone) throw new BadRequestException('La persona no tiene teléfono.');
    if (!person.consent) {
      throw new BadRequestException(
        'La persona no tiene consentimiento de WhatsApp (o se dio de baja).',
      );
    }

    const delivery = await this.deliverTemplate(program, e, person, {
      templateKey: params.templateKey,
      values: params.values,
      urlSuffix: params.urlSuffix,
      dedupeKey: `genon:manual:${String(e._id)}:${params.step}:${now.getTime()}`,
      segment: e.segment,
      step: params.step,
      holdout: false,
      dryRun: false,
      actionData: params.actionData,
      at: now,
      manual: true,
    });
    if (delivery.result !== 'sent' && delivery.result !== 'fallback_email') {
      throw new BadRequestException(delivery.reason || `No se envió (${delivery.result}).`);
    }
    const advanced = Boolean(params.advance && params.advance.segment === e.segment);
    if (advanced) await this.advance(program, e, params.advance!.step, now, null);
    return {
      result: delivery.result,
      template: params.templateKey,
      phone: maskPhone(person.phone),
      segment: e.segment,
      advanced,
    };
  }

  /**
   * Envía una plantilla aprobada a un teléfono de prueba con una inscripción
   * de prueba (los botones y el reto siguen ahí sin marcar nada ni contar en
   * las métricas). La usan los toques de la secuencia y los disparadores.
   */
  async sendTestTemplate(
    program: GenOnProgram,
    params: {
      userId: string;
      eventId: string;
      organizationId: string;
      segment: GenOnSegment;
      progress: number;
      lastStepKey: string | null;
      lastStepDay: number | null;
      templateKey: string;
      values: Record<string, string | number | null>;
      urlSuffix: string;
      to: string;
      actionData?: Record<string, string>;
    },
  ) {
    const phone = String(params.to || '').replace(/\D/g, '');
    if (phone.length < 10) throw new BadRequestException('Teléfono de prueba inválido');
    if (!this.gateway.hasTemplateApi) {
      throw new BadRequestException(
        'Faltan WHATSAPP_GATEWAY_URL o WHATSAPP_GATEWAY_API_KEY en el servidor',
      );
    }
    const template = await this.templates.byKey(params.templateKey);
    const version = this.sendableVersion(template, false);
    if (!version) {
      throw new BadRequestException(
        `La plantilla "${params.templateKey}" no está aprobada en Meta: envíala y actualiza su estado en Plantillas.`,
      );
    }

    const test = await this.enrollmentModel
      .findOneAndUpdate(
        {
          program_id: String(program._id),
          event_id: params.eventId,
          user_id: params.userId,
          test: true,
        },
        {
          $set: {
            organization_id: params.organizationId,
            segment: params.segment,
            segment_since: new Date(),
            last_step_key: params.lastStepKey,
            last_step_day: params.lastStepDay,
            progress: params.progress,
            phone_tail: phoneTail(phone),
            test_phone: phone,
            exited: false,
            paused: false,
            awaiting_feedback: false,
          },
        },
        { upsert: true, new: true },
      )
      .exec();

    const access = await this.withAccess(
      program,
      { user_id: params.userId, organization_id: params.organizationId },
      { values: params.values, urlSuffix: params.urlSuffix, dryRun: false },
      'admin',
    );
    let components: ReturnType<typeof buildSendComponents>;
    try {
      components = buildSendComponents({
        variables: version.variables,
        values: access.values,
        buttons: version.buttons,
        urlSuffix: access.urlSuffix,
        payloadFor: (b) => buttonPayload(String(test._id), b.action, params.actionData),
      });
    } catch (error) {
      // El envío real omite el toque; en la prueba se explica por qué
      throw new BadRequestException(
        `${(error as Error).message}. Con este usuario el envío real omitiría este mensaje.`,
      );
    }
    const outcome = await this.gateway.sendTemplateComponents({
      to: phone,
      templateName: version.meta_name,
      languageCode: version.language,
      components,
    });
    return {
      sent: true,
      message_id: outcome.messageId,
      template: version.meta_name,
      text: renderText(version.body, params.values),
    };
  }

  private findStep(program: GenOnProgram, stepKey: string) {
    for (const segment of FLOW_SEGMENTS) {
      const step = (program.flows?.[segment] || []).find((s) => s.key === stepKey);
      if (step) return { step, segment };
    }
    throw new NotFoundException(`El toque "${stepKey}" no existe en el programa`);
  }

  /** Estado de un usuario en un curso (calcula el curso completo). */
  async loadForUser(
    program: GenOnProgram,
    userId: string,
    eventId: string,
    now: Date,
  ) {
    if (!(program.event_ids?.length ? program.event_ids.includes(eventId) : true)) {
      throw new BadRequestException('El curso no pertenece al programa');
    }
    const course = await this.context.loadCourse(eventId);
    if (!course || !program.organization_ids.includes(course.organizationId)) {
      throw new BadRequestException('El curso no pertenece a las organizaciones del programa');
    }
    const event = { _id: new Types.ObjectId(eventId), name: course.eventName, organizer_id: course.organizationId };
    const { rows } = await this.snapshots.computeEvent(event, course.organizationId, now);
    const row = rows.find((r) => r.user_id === String(userId));
    if (!row) throw new NotFoundException('El usuario no está inscrito en este curso');
    const stats = await this.context.loadStats(
      course,
      new Map(rows.map((r) => [r.user_id, r.course_progress])),
      now,
    );
    return { course, stats, row };
  }
}

/** Número estable 0..n-1 a partir de un texto (FNV-1a). */
function stableInt(seed: string, n: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % Math.max(1, n);
}

/**
 * Datos sociales inventados para que todas las variantes del toque cumplan
 * sus condiciones (solo organizaciones de prueba): cada métrica queda un poco
 * por encima del mínimo, estable por persona y toque. El avance de la
 * persona no se inventa.
 */
export function inventSocialData(step: GenOnStep, ctx: PersonContext, seed: string): PersonContext {
  const metrics = { ...ctx.metrics };
  const values = { ...ctx.values };
  for (const v of step.variants || []) {
    for (const c of v.conditions || []) {
      if (c.metric === 'avance') continue;
      const min = Math.max(0, Number(c.min) || 0);
      const invented =
        c.metric === 'pct_terminaron_desde_aqui'
          ? Math.min(100, Math.max(min, 1) + stableInt(`${seed}:${c.metric}`, 21))
          : Math.max(min, 1) + stableInt(`${seed}:${c.metric}`, Math.max(3, Math.round(min / 2)));
      // El dato real se respeta si ya llega al mínimo
      if ((metrics[c.metric] ?? 0) < Math.max(min, 1)) metrics[c.metric] = invented;
    }
  }
  for (const key of ['n_egresados', 'n_activos_semana', 'n_avanzaron', 'pct_terminaron_desde_aqui'] as const) {
    if (key in values) values[key] = metrics[key];
  }
  return { ...ctx, metrics, values };
}
