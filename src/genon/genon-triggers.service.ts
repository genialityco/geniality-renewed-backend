import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Event } from 'src/events/schemas/event.schema';
import { Quiz } from 'src/quiz/schemas/quiz.schema';
import { UserQuizAttempt } from 'src/user-quiz-attempt/schemas/user-quiz-attempt.schema';
import { Certificate } from 'src/certificates/schemas/certificate.schema';
import { ProgressEvent } from 'src/progress-events/schemas/progress-event.schema';
import { localWeekKey } from 'src/engagement/engagement-policy';
import {
  GenOnProgram,
  GenOnTriggerKey,
  GenOnTriggersConfig,
} from './schemas/genon-program.schema';
import { GenOnEnrollment, GenOnQueued } from './schemas/genon-enrollment.schema';
import { GenOnContextService, CourseData, CourseStats } from './genon-context.service';
import { DispatchOutcome, GenOnEngineService, maxSendsPerRun } from './genon-engine.service';
import { withTriggerDefaults } from './genon-defaults';
import { GenOnTemplatesService } from './genon-templates.service';
import { extractVariables, renderText } from './genon-variables';
import { localDate, stepSendTime, zonedTime } from './genon-schedule';
import {
  applyShields,
  daysToBridge,
  medalFor,
  StreakState,
  streakState,
} from './genon-streak';

const DAY_MS = 24 * 60 * 60 * 1000;
// Al activar los disparadores no se mira más atrás de esto
const FIRST_CHECK_LOOKBACK_MS = 15 * 60 * 1000;
const STREAK_LOOKBACK_DAYS = 60;
// Nota mínima por defecto de un examen (igual que el frontend)
const DEFAULT_PASS_MARK = 60;
const QUARTERS = [25, 50, 75, 100];

/** Cómo aparece cada disparador en la bitácora y en los resultados. */
export const TRIGGER_STEP: Record<GenOnTriggerKey, string> = {
  module_completed: '3.1',
  weekly_social: '3.2',
  video_challenge: '3.3',
  streak_milestone: '3.4 hito',
  streak_risk: '3.4 riesgo',
  streak_recovery: '3.4 recuperación',
  exam_reminder: 'examen',
  certificate: 'certificado',
};

// Solo para el segmento 3 (si deja de estar activo, se descartan)
const ACTIVE_ONLY: GenOnTriggerKey[] = [
  'module_completed',
  'weekly_social',
  'video_challenge',
  'streak_milestone',
  'streak_risk',
  'streak_recovery',
];

// No aplican a quien ya terminó el curso (si egresa, se descartan)
const NOT_GRADUATED: GenOnTriggerKey[] = ['exam_reminder'];

/**
 * Racha de una persona en un programa: cuentan sus actividades y retos en
 * todos los cursos del programa. Se guarda en cada una de sus inscripciones,
 * pero los mensajes de racha los lleva solo una (`lead`).
 */
export interface PersonStreak {
  state: StreakState;
  /** Actividades terminadas y retos superados por día */
  days: Map<string, { activities: number; challenges: number }>;
  /** Días recuperados con un reto */
  bridged: Set<string>;
  /** Días sin estudio cubiertos por un protector */
  shielded: Set<string>;
  /** Protectores guardados */
  shields: number;
  shieldEarnedToday: boolean;
  best: number;
  enrollments: GenOnEnrollment[];
  /** Inscripción que lleva los mensajes de racha: activa, la más antigua */
  lead: GenOnEnrollment | null;
  /** Disparos ya hechos en cualquiera de sus cursos */
  fired: Set<string>;
  /** Logros ya mostrados en la plataforma, en cualquiera de sus cursos */
  seen: Set<string>;
  /** Semanas con aviso de racha en riesgo */
  riskWeeks: Set<string>;
}

/** Un hito de racha se reconoce una sola vez por racha (día de inicio y días). */
export const milestoneDedupe = (start: string, days: number) => `milestone:${start}:${days}`;

function idVariants(id: unknown): any[] {
  const raw = String(id);
  return Types.ObjectId.isValid(raw) && String(new Types.ObjectId(raw)) === raw
    ? [raw, new Types.ObjectId(raw)]
    : [raw];
}

type Candidate = Omit<GenOnQueued, 'due_at' | 'expires_at'> & {
  due_at?: Date;
  expires_at?: Date;
};

interface CourseCache {
  course: CourseData;
  stats: CourseStats;
}

/**
 * Mensajes por disparador de Gen.ON (fase 2): segmento 3 (módulo terminado,
 * comparación semanal, reto del video, racha) y los que aplican a todos
 * (recordatorio de examen, certificado). Detecta, encola por persona y
 * despacha en su franja según la prioridad del programa.
 */
@Injectable()
export class GenOnTriggersService {
  private readonly logger = new Logger(GenOnTriggersService.name);

  constructor(
    @InjectModel(GenOnProgram.name)
    private readonly programModel: Model<GenOnProgram>,
    @InjectModel(GenOnEnrollment.name)
    private readonly enrollmentModel: Model<GenOnEnrollment>,
    @InjectModel(Event.name) private readonly eventModel: Model<Event>,
    @InjectModel(Quiz.name) private readonly quizModel: Model<Quiz>,
    @InjectModel(UserQuizAttempt.name)
    private readonly attemptModel: Model<UserQuizAttempt>,
    @InjectModel(Certificate.name)
    private readonly certificateModel: Model<Certificate>,
    @InjectModel(ProgressEvent.name)
    private readonly progressEventModel: Model<ProgressEvent>,
    private readonly context: GenOnContextService,
    private readonly engine: GenOnEngineService,
    private readonly templates: GenOnTemplatesService,
  ) {}

  /**
   * Una pasada completa del programa: segmentación y secuencias (motor) y
   * luego los disparadores. La usan el cron y "Ejecutar ahora".
   */
  async run(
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
    const budget = opts.budget ?? maxSendsPerRun();
    const { segmentation, outcomes } = await this.engine.runProgram(program, now, opts);
    const cfg = withTriggerDefaults(program.triggers);
    const cache = this.courseCache(program, now);
    const detected: Record<string, number> = {};
    try {
      // Tras segmentar (una vez al día): racha, semanal, examen, certificado
      if (segmentation) Object.assign(detected, await this.detectDaily(program, cfg, now, cache));
      for (const [k, v] of Object.entries(
        await this.detectFromActivity(program, cfg, now, cache),
      )) {
        detected[k] = (detected[k] || 0) + v;
      }
    } catch (error) {
      this.logger.warn(
        `Gen.ON "${program.name}": detección de disparadores falló: ${(error as Error).message}`,
      );
    }
    const left = Math.max(0, budget - outcomes.length);
    const triggered = left
      ? await this.dispatchQueue(
          program,
          cfg,
          now,
          dryRun,
          left,
          cache,
          dryRun ? opts.planUntil : undefined,
        )
      : [];
    return { segmentation, detected, outcomes: [...outcomes, ...triggered] };
  }

  /**
   * Envía ya el próximo mensaje programado de cada persona (secuencia y
   * disparadores encolados) sin esperar su franja. Antes vuelve a segmentar a
   * quien avanzó y revisa los disparadores diarios, para que salga lo que
   * toca ahora. Uno por persona y pasada, con las mismas reglas del despacho
   * normal (tope, control, consentimiento).
   */
  async sendScheduledNow(program: GenOnProgram, now: Date, budget: number) {
    const dryRun = program.mode !== 'live';
    const outcomes = await this.engine.dispatchAhead(program, now, dryRun, budget);
    const cfg = withTriggerDefaults(program.triggers);
    const cache = this.courseCache(program, now);
    // Antes, los disparadores diarios (racha, examen, certificado): si la
    // situación cambió desde la revisión del día (p. ej. la racha en Pruebas),
    // salen ya. Lo que ya se envió o encoló no se repite.
    await this.detectDaily(program, cfg, now, cache);
    const left = Math.max(0, budget - outcomes.length);
    const triggered = left
      ? await this.dispatchQueue(program, cfg, now, dryRun, left, cache, undefined, true)
      : [];
    return [...outcomes, ...triggered];
  }

  /** Curso y estadísticas por curso, cargados una vez por pasada. */
  private courseCache(program: GenOnProgram, now: Date) {
    const caches = new Map<string, CourseCache | null>();
    return async (eventId: string) => {
      if (!caches.has(eventId)) {
        caches.set(eventId, await this.engine.loadCourseCache(program, eventId, now));
      }
      return caches.get(eventId) || null;
    };
  }

  // ───────────────────────── Detección por actividad ─────────────────────────

  /** Actividades completadas desde la última revisión: módulo terminado y reto del video. */
  async detectFromActivity(
    program: GenOnProgram,
    cfg: GenOnTriggersConfig,
    now: Date,
    cache: (eventId: string) => Promise<CourseCache | null>,
  ): Promise<Record<string, number>> {
    const since =
      program.last_event_check || new Date(now.getTime() - FIRST_CHECK_LOOKBACK_MS);
    await this.programModel
      .updateOne({ _id: program._id }, { $set: { last_event_check: now } })
      .exec();
    if (!cfg.module_completed.enabled && !cfg.video_challenge.enabled) return {};

    const eventIds = (await this.engine.programEvents(program)).map((e: any) =>
      String(e._id),
    );
    if (!eventIds.length) return {};
    const done = await this.progressEventModel.collection
      .find(
        {
          type: 'activity_progress',
          to: { $gte: 100 },
          event_id: { $in: eventIds },
          at: { $gt: since, $lte: now },
        },
        { projection: { user_id: 1, event_id: 1, activity_id: 1, at: 1 } },
      )
      .toArray();

    const byPerson = new Map<string, { eventId: string; userId: string; activities: string[] }>();
    for (const d of done as any[]) {
      const key = `${d.event_id}:${d.user_id}`;
      const entry = byPerson.get(key) || {
        eventId: String(d.event_id),
        userId: String(d.user_id),
        activities: [],
      };
      entry.activities.push(String(d.activity_id));
      byPerson.set(key, entry);
    }

    const counts: Record<string, number> = {};
    for (const { eventId, userId, activities } of byPerson.values()) {
      const e = await this.enrollmentModel
        .findOne({
          program_id: String(program._id),
          event_id: eventId,
          user_id: userId,
          test: false,
          exited: false,
        })
        .exec();
      const entry = e ? await cache(eventId) : null;
      if (!e || !entry) continue;
      // Completó algo ahora: el avance real puede ser más nuevo que la caché
      const completed = new Set(entry.stats.completedByUser.get(userId) || []);
      activities.forEach((a) => completed.add(a));
      const candidates: Candidate[] = [];

      if (cfg.module_completed.enabled) {
        const modules = this.context.modulesOf(entry.course);
        const doneNow = modules
          .filter((m) => m.activityIds.every((id) => completed.has(id)))
          .map((m) => m.id);
        if (e.modules_done === null || e.modules_done === undefined) {
          // Primera vez: foto inicial sin felicitar por módulos viejos
          await this.enrollmentModel
            .updateOne({ _id: e._id }, { $set: { modules_done: doneNow } })
            .exec();
        } else {
          const fresh = doneNow.filter((id) => !e.modules_done!.includes(id));
          if (fresh.length) {
            const last = modules.filter((m) => fresh.includes(m.id)).pop()!;
            const next = modules.find((m) => m.order > last.order && !doneNow.includes(m.id));
            candidates.push({
              key: 'module_completed',
              dedupe: `module:${last.id}`,
              template_key: cfg.module_completed.template_key,
              data: {
                modulo: last.name,
                siguiente_modulo: next?.name || 'el cierre del curso',
              },
            });
            await this.enrollmentModel
              .updateOne({ _id: e._id }, { $set: { modules_done: doneNow } })
              .exec();
          }
        }
      }

      if (cfg.video_challenge.enabled) {
        const skippable = new Set(program.courses?.[eventId]?.skippable_activity_ids || []);
        for (const activityId of activities) {
          const idx = entry.course.activities.findIndex((a) => a.id === activityId);
          const next = idx >= 0 ? entry.course.activities[idx + 1] : null;
          if (
            next &&
            skippable.has(next.id) &&
            !completed.has(next.id) &&
            (entry.course.questions.get(next.id)?.eligible || 0) >=
              cfg.video_challenge.num_questions
          ) {
            candidates.push({
              key: 'video_challenge',
              dedupe: `video:${next.id}`,
              template_key: cfg.video_challenge.template_key,
              data: {
                video: next.name,
                video_id: next.id,
                min_video: this.context.minutesFor(program, eventId, next),
                url_suffix: `${entry.course.organizationId}/activitydetail/${next.id}`,
              },
            });
          }
        }
      }

      const added = await this.enqueue(program, e, candidates, now);
      for (const c of added) counts[c] = (counts[c] || 0) + 1;
    }
    return counts;
  }

  // ───────────────────────── Detección diaria ─────────────────────────

  async detectDaily(
    program: GenOnProgram,
    cfg: GenOnTriggersConfig,
    now: Date,
    cache: (eventId: string) => Promise<CourseCache | null>,
  ): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    for (const event of await this.engine.programEvents(program)) {
      const eventId = String(event._id);
      try {
        const entry = await cache(eventId);
        if (!entry) continue;
        const enrollments = await this.enrollmentModel
          .find({
            program_id: String(program._id),
            event_id: eventId,
            test: false,
            exited: false,
          })
          .exec();
        if (!enrollments.length) continue;
        const data = await this.loadDailyData(program, cfg, entry, enrollments, now);
        for (const e of enrollments) {
          const candidates = this.dailyCandidates(program, cfg, entry, data, e, now);
          const person = data.streaks.get(e.user_id) || null;
          await this.saveStreak(e, person);
          const added = await this.enqueue(program, e, candidates, now, person?.fired);
          for (const c of added) counts[c] = (counts[c] || 0) + 1;
        }
      } catch (error) {
        this.logger.warn(
          `Gen.ON: disparadores diarios del curso ${eventId} fallaron: ${(error as Error).message}`,
        );
      }
    }
    return counts;
  }

  /** Datos del curso para los disparadores diarios (una consulta por tipo). */
  async loadDailyData(
    program: GenOnProgram,
    cfg: GenOnTriggersConfig,
    { course, stats }: CourseCache,
    enrollments: GenOnEnrollment[],
    now: Date,
  ) {
    const tz = program.timezone;
    const today = localDate(now, tz);
    const userIds = enrollments.map((e) => e.user_id);
    const eventVals = idVariants(course.eventId);

    const [quizzes, event, certified, recent] = await Promise.all([
      this.quizModel.collection
        .find(
          { eventId: { $in: eventVals }, enabled: { $ne: false } },
          { projection: { id: 1, moduleId: 1, 'config.nota': 1 } },
        )
        .toArray(),
      Types.ObjectId.isValid(course.eventId)
        ? this.eventModel.collection.findOne(
            { _id: new Types.ObjectId(course.eventId) },
            {
              projection: {
                certificate_gating_enabled: 1,
                certificate_required_activities: 1,
                certificate_required_exams: 1,
              },
            },
          )
        : null,
      this.certificateModel.collection.distinct('userId', {
        eventId: { $in: eventVals },
        status: 'COMPLETED',
        userId: { $in: userIds.flatMap(idVariants) },
      }),
      this.progressEventModel.collection
        .find(
          {
            type: 'activity_progress',
            to: { $gte: 100 },
            event_id: course.eventId,
            user_id: { $in: userIds },
            at: { $gte: new Date(now.getTime() - STREAK_LOOKBACK_DAYS * DAY_MS) },
          },
          { projection: { user_id: 1, at: 1 } },
        )
        .toArray(),
    ]);

    const quizKeys = quizzes.flatMap((q: any) => [String(q._id), q.id].filter(Boolean));
    const attempts = quizKeys.length
      ? await this.attemptModel.collection
          .find(
            { quizId: { $in: quizKeys }, userId: { $in: userIds } },
            { projection: { quizId: 1, userId: 1, score: 1 } },
          )
          .toArray()
      : [];
    // Mejor nota por persona y examen (por _id del examen)
    const quizIdByKey = new Map<string, string>();
    for (const q of quizzes as any[]) {
      quizIdByKey.set(String(q._id), String(q._id));
      if (q.id) quizIdByKey.set(String(q.id), String(q._id));
    }
    const bestScore = new Map<string, number>();
    for (const a of attempts as any[]) {
      const quizId = quizIdByKey.get(String(a.quizId));
      if (!quizId) continue;
      const key = `${a.userId}:${quizId}`;
      bestScore.set(key, Math.max(bestScore.get(key) ?? -1, Number(a.score) || 0));
    }

    const weekly = new Map<string, number>();
    const weekStart = now.getTime() - 7 * DAY_MS;
    for (const r of recent as any[]) {
      if (new Date(r.at).getTime() >= weekStart) {
        weekly.set(String(r.user_id), (weekly.get(String(r.user_id)) || 0) + 1);
      }
    }
    // La racha es de la persona: cuentan todos sus cursos del programa
    const streaks = await this.personStreaks(program, userIds, now);

    return {
      today,
      quizzes: quizzes as any[],
      bestScore,
      gating: event as any,
      certified: new Set((certified as any[]).map(String)),
      weekly,
      // Cohorte de la comparación semanal: activos del curso
      cohort: enrollments.filter((e) => e.segment === 'active').map((e) => weekly.get(e.user_id) || 0),
      streaks,
      stats,
    };
  }

  private dailyCandidates(
    program: GenOnProgram,
    cfg: GenOnTriggersConfig,
    { course, stats }: CourseCache,
    data: Awaited<ReturnType<GenOnTriggersService['loadDailyData']>>,
    e: GenOnEnrollment,
    now: Date,
  ): Candidate[] {
    const candidates: Candidate[] = [];
    const completedAt = stats.completedAt.get(e.user_id) || new Map<string, Date>();
    const completed = stats.completedByUser.get(e.user_id) || new Set<string>();
    const modules = this.context.modulesOf(course);

    // Recordatorio de examen (todos los segmentos menos egresados)
    if (cfg.exam_reminder.enabled && e.segment !== 'graduated') {
      for (const quiz of data.quizzes) {
        const quizId = String(quiz._id);
        if (data.bestScore.has(`${e.user_id}:${quizId}`)) continue;
        const module = quiz.moduleId
          ? modules.find((m) => m.id === String(quiz.moduleId))
          : null;
        if (quiz.moduleId && !module) continue;
        if (!quiz.moduleId && !cfg.exam_reminder.include_final) continue;
        const ids = module ? module.activityIds : course.activities.map((a) => a.id);
        if (!ids.length || !ids.every((id) => completed.has(id))) continue;
        const last = Math.max(...ids.map((id) => completedAt.get(id)?.getTime() || 0));
        if (now.getTime() - last < cfg.exam_reminder.days_after * DAY_MS) continue;
        candidates.push({
          key: 'exam_reminder',
          dedupe: `exam:${quizId}`,
          template_key: cfg.exam_reminder.template_key,
          data: {
            modulo: module?.name || course.eventName,
            url_suffix: `${course.organizationId}/course/${course.eventId}/quiz/${quizId}`,
          },
        });
      }
    }

    // Certificado listo sin descargar (egresados)
    if (
      cfg.certificate.enabled &&
      e.segment === 'graduated' &&
      !data.certified.has(e.user_id) &&
      this.certificateUnlocked(data, e.user_id, completed.size)
    ) {
      candidates.push({
        key: 'certificate',
        dedupe: 'certificate',
        template_key: cfg.certificate.template_key,
        data: { url_suffix: `${course.organizationId}/course/${course.eventId}` },
      });
    }

    if (e.segment !== 'active') return candidates;

    // Racha académica: es de la persona, así que sus mensajes los lleva una
    // sola de sus inscripciones
    const person = data.streaks.get(e.user_id);
    const s = person?.state;
    const isLead = !person?.lead || String(person.lead._id) === String(e._id);
    if (cfg.streak.enabled && person && s && isLead) {
      if (
        cfg.streak.milestones.includes(s.throughYesterday) &&
        s.startThroughYesterday
      ) {
        candidates.push({
          key: 'streak_milestone',
          dedupe: milestoneDedupe(s.startThroughYesterday, s.throughYesterday),
          template_key: cfg.streak.milestone_template_key,
          data: {
            racha: s.throughYesterday,
            medalla: medalFor(s.throughYesterday, cfg.streak.milestones)?.name,
          },
          expires_at: new Date(now.getTime() + DAY_MS),
        });
      }
      const week = localWeekKey(now, program.timezone);
      const riskAt = zonedTime(data.today, cfg.streak.risk_time, program.timezone);
      // Con un protector guardado, hoy sin estudio no corta la racha
      if (
        cfg.streak.risk_enabled &&
        s.throughYesterday >= cfg.streak.risk_min &&
        !s.activeToday &&
        person.shields === 0 &&
        !person.riskWeeks.has(week) &&
        riskAt.getTime() > now.getTime()
      ) {
        candidates.push({
          key: 'streak_risk',
          dedupe: `risk:${data.today}`,
          template_key: cfg.streak.risk_template_key,
          data: { racha: s.throughYesterday },
          due_at: riskAt,
          expires_at: zonedTime(data.today, '23:59', program.timezone),
          unless_active_today: true,
        });
      }
      if (
        cfg.streak.recovery_enabled &&
        s.broken &&
        s.broken.count >= cfg.streak.recovery_min
      ) {
        const review = this.context.reviewActivityFor(
          course,
          completedAt,
          program.challenge?.num_questions || 3,
        );
        if (review) {
          candidates.push({
            key: 'streak_recovery',
            dedupe: `recovery:${s.broken.lastDay}`,
            template_key: cfg.streak.recovery_template_key,
            data: { ultima_actividad: review.name, racha: s.broken.count },
            expires_at: new Date(now.getTime() + DAY_MS),
          });
        }
      }
    }

    // Comparación social semanal (con curso foco, solo la de ese curso)
    const weekday = new Date(`${data.today}T12:00:00Z`).getUTCDay();
    if (
      cfg.weekly_social.enabled &&
      !(program.focus_latest_course && e.focus === false) &&
      weekday === cfg.weekly_social.weekday &&
      data.cohort.length >= (program.social_min || 0)
    ) {
      const mine = data.weekly.get(e.user_id) || 0;
      if (mine > 0) {
        const below = data.cohort.filter((n) => n < mine).length;
        const percentil = Math.round((below / data.cohort.length) * 100);
        const week = localWeekKey(now, program.timezone);
        if (percentil >= 50) {
          candidates.push({
            key: 'weekly_social',
            dedupe: `weekly:${week}`,
            template_key: cfg.weekly_social.above_template_key,
            data: { percentil },
          });
        } else {
          const hito = QUARTERS.find((q) => q > (e.progress || 0)) || 100;
          const needed = Math.ceil((hito / 100) * course.activities.length);
          candidates.push({
            key: 'weekly_social',
            dedupe: `weekly:${week}`,
            template_key: cfg.weekly_social.below_template_key,
            data: {
              actividades_semana: mine,
              hito: hito === 100 ? 'el final del curso' : `el ${hito} % del curso`,
              faltan_hito: Math.max(1, needed - completed.size),
            },
          });
        }
      }
    }
    return candidates;
  }

  /** Misma regla que el frontend (getCertificateGate): sin reglas, sigue bloqueado. */
  private certificateUnlocked(
    data: { gating: any; quizzes: any[]; bestScore: Map<string, number> },
    userId: string,
    completedCount: number,
  ): boolean {
    const g = data.gating;
    if (!g?.certificate_gating_enabled) return false;
    if (
      g.certificate_required_activities != null &&
      completedCount < g.certificate_required_activities
    ) {
      return false;
    }
    if (g.certificate_required_exams != null) {
      const passed = data.quizzes.filter((q) => {
        const best = data.bestScore.get(`${userId}:${String(q._id)}`);
        return best !== undefined && best >= (q.config?.nota ?? DEFAULT_PASS_MARK);
      }).length;
      if (passed < g.certificate_required_exams) return false;
    }
    return true;
  }

  private async saveStreak(e: GenOnEnrollment, person: PersonStreak | null) {
    if (!person) return;
    const s = person.state;
    const best = Math.max(e.streak?.best || 0, person.best);
    await this.enrollmentModel
      .updateOne(
        { _id: e._id },
        {
          $set: {
            streak: {
              current: s.current,
              best,
              last_day: s.lastValidDay,
              updated_on: new Date().toISOString().slice(0, 10),
            },
          },
        },
      )
      .exec();
  }

  // ───────────────────────── Cola ─────────────────────────

  /** Encola los disparos nuevos (no repetidos). Devuelve las claves encoladas. */
  async enqueue(
    program: GenOnProgram,
    e: GenOnEnrollment,
    candidates: Candidate[],
    now: Date,
    /** Disparos ya hechos en otras inscripciones de la persona (racha) */
    alsoFired?: Set<string>,
  ): Promise<GenOnTriggerKey[]> {
    const fired = new Set([...(e.fired || []), ...(alsoFired || [])]);
    const fresh = candidates.filter((c) => !fired.has(c.dedupe));
    if (!fresh.length) return [];
    const queued: GenOnQueued[] = fresh.map((c) => {
      const due =
        c.due_at ||
        stepSendTime({
          segmentSince: now,
          day: 0,
          slot: e.slot || program.send_slots?.[0] || '12:00',
          timeZone: program.timezone,
          blockedWeekdays: program.blocked_weekdays,
          now,
        });
      return {
        ...c,
        due_at: due,
        expires_at: c.expires_at || new Date(due.getTime() + 2 * DAY_MS),
      };
    });
    await this.enrollmentModel
      .updateOne(
        { _id: e._id },
        {
          $push: { queue: { $each: queued } },
          $addToSet: { fired: { $each: queued.map((q) => q.dedupe) } },
        },
      )
      .exec();
    return queued.map((q) => q.key);
  }

  /**
   * Envía, por persona, el disparo pendiente de mayor prioridad (uno por
   * ejecución; el tope semanal frena los demás, como pide el documento).
   */
  async dispatchQueue(
    program: GenOnProgram,
    cfg: GenOnTriggersConfig,
    now: Date,
    dryRun: boolean,
    budget: number,
    cache: (eventId: string) => Promise<CourseCache | null>,
    planUntil?: Date,
    /** Envía ya lo encolado aunque su franja no haya llegado */
    ahead = false,
  ): Promise<DispatchOutcome[]> {
    const until = ahead
      ? new Date(8.64e15)
      : planUntil && planUntil > now
        ? planUntil
        : now;
    const due = await this.enrollmentModel
      .find({
        program_id: String(program._id),
        test: false,
        exited: false,
        'queue.due_at': { $lte: until },
      })
      .limit(budget)
      .exec();

    const outcomes: DispatchOutcome[] = [];
    for (const e of due) {
      const outcome = await this.dispatchOne(program, cfg, e, now, until, dryRun, cache, ahead);
      if (outcome) outcomes.push(outcome);
    }
    return outcomes;
  }

  /** Envía el disparo listo de mayor prioridad de una persona (si hay). */
  private async dispatchOne(
    program: GenOnProgram,
    cfg: GenOnTriggersConfig,
    e: GenOnEnrollment,
    now: Date,
    until: Date,
    dryRun: boolean,
    cache: (eventId: string) => Promise<CourseCache | null>,
    ahead: boolean,
  ): Promise<DispatchOutcome | null> {
    const priority = (key: GenOnTriggerKey) => {
      const i = cfg.priority.indexOf(key);
      return i < 0 ? 99 : i;
    };
    const live = (e.queue || []).filter(
      (q) =>
        new Date(q.expires_at).getTime() > now.getTime() &&
        (!ACTIVE_ONLY.includes(q.key) || e.segment === 'active') &&
        (!NOT_GRADUATED.includes(q.key) || e.segment !== 'graduated'),
    );
    const ready = live
      .filter((q) => new Date(q.due_at).getTime() <= until.getTime())
      .sort((a, b) => priority(a.key) - priority(b.key));
    const item = ready[0];
    if (!item) {
      await this.setQueue(e, live);
      return null;
    }
    try {
      // Lo planeado por adelantado queda registrado a la hora en que saldría
      // (al adelantarlo a mano, sale ahora)
      const at = ahead
        ? now
        : new Date(Math.max(now.getTime(), new Date(item.due_at).getTime()));
      const outcome = await this.sendQueued(program, e, item, at, dryRun, cache);
      let rest = live.filter((q) => q !== item);
      if (outcome.result === 'capped') {
        // Se reintenta en la franja del día siguiente mientras no venza
        rest = [...rest, { ...item, due_at: this.nextSlot(program, e, now) }];
      }
      await this.setQueue(e, rest);
      if (item.key === 'streak_risk' && outcome.result !== 'capped') {
        await this.enrollmentModel
          .updateOne(
            { _id: e._id },
            { $set: { streak_risk_week: localWeekKey(now, program.timezone) } },
          )
          .exec();
      }
      return outcome;
    } catch (error) {
      const reason = (error as Error).message;
      await this.setQueue(e, live.filter((q) => q !== item));
      return this.outcome(e, item, 'error', reason);
    }
  }

  private async sendQueued(
    program: GenOnProgram,
    e: GenOnEnrollment,
    item: GenOnQueued,
    now: Date,
    dryRun: boolean,
    cache: (eventId: string) => Promise<CourseCache | null>,
  ): Promise<DispatchOutcome> {
    if (item.unless_active_today && (await this.activeToday(program, e, now))) {
      return this.outcome(e, item, 'skipped', 'ya tuvo actividad hoy');
    }
    const entry = await cache(e.event_id);
    if (!entry) return this.outcome(e, item, 'skipped', 'curso no encontrado');
    const person = await this.engine.resolvePerson(e.organization_id, e.user_id);
    if (!person.phone || !person.consent) {
      return this.outcome(
        e,
        item,
        'skipped',
        !person.phone ? 'sin teléfono' : 'sin consentimiento',
      );
    }
    const ctx = this.context.forPerson(
      program,
      entry.course,
      entry.stats,
      { userId: e.user_id, fullName: person.name, email: person.email, progress: e.progress },
      e.segment,
    );
    const { url_suffix, video_id, ...values } = item.data || {};
    const delivery = await this.engine.deliverTemplate(program, e, person, {
      templateKey: item.template_key,
      values: { ...ctx.values, ...values },
      urlSuffix: url_suffix || ctx.urlSuffix,
      dedupeKey: `genon:${String(e._id)}:${item.dedupe}:${localDate(now, program.timezone)}`,
      segment: e.segment,
      step: TRIGGER_STEP[item.key],
      holdout: e.holdout,
      dryRun,
      actionData: video_id ? { video_id } : undefined,
      at: now,
    });
    if (delivery.result === 'not_approved' || delivery.result === 'missing_data') {
      return this.outcome(e, item, 'skipped', delivery.reason);
    }
    return this.outcome(e, item, delivery.result);
  }

  /** ¿Completó una actividad o superó un reto hoy, en cualquier curso? (racha en riesgo) */
  private async activeToday(program: GenOnProgram, e: GenOnEnrollment, now: Date) {
    return (await this.personStreak(program, e.user_id, now)).state.activeToday;
  }

  private nextSlot(program: GenOnProgram, e: GenOnEnrollment, now: Date): Date {
    return stepSendTime({
      segmentSince: new Date(now.getTime() + DAY_MS),
      day: 0,
      slot: e.slot || program.send_slots?.[0] || '12:00',
      timeZone: program.timezone,
      blockedWeekdays: program.blocked_weekdays,
      now,
    });
  }

  private async setQueue(e: GenOnEnrollment, queue: GenOnQueued[]) {
    await this.enrollmentModel.updateOne({ _id: e._id }, { $set: { queue } }).exec();
  }

  private outcome(
    e: GenOnEnrollment,
    item: GenOnQueued,
    result: DispatchOutcome['result'],
    reason?: string,
  ): DispatchOutcome {
    return {
      enrollment_id: String(e._id),
      user_id: e.user_id,
      event_id: e.event_id,
      segment: e.segment,
      step: TRIGGER_STEP[item.key],
      result,
      ...(reason ? { reason } : {}),
    };
  }

  // ───────────────────────── Racha (para la conversación) ─────────────────────────

  /**
   * Tras superar un reto: si la racha estaba cortada dentro de la ventana de
   * recuperación, puentea los días sin estudio. Devuelve la racha actual.
   */
  async applyChallengeToStreak(
    program: GenOnProgram,
    e: GenOnEnrollment,
    now: Date,
  ): Promise<number> {
    const cfg = withTriggerDefaults(program.triggers);
    const today = localDate(now, program.timezone);
    const person = await this.personStreak(program, e.user_id, now);
    const valid = new Set(person.days.keys());
    // El reto de hoy ya cuenta
    valid.add(today);

    const covered = new Set([...person.bridged, ...person.shielded]);
    const gap = daysToBridge(
      [...valid].filter((d) => d !== today),
      covered,
      today,
      cfg.streak.recovery_window_days,
    );
    if (gap.length) {
      gap.forEach((d) => covered.add(d));
      await this.enrollmentModel
        .updateOne({ _id: e._id }, { $addToSet: { streak_bridged: { $each: gap } } })
        .exec();
    }
    const s = streakState(valid, covered, today);
    const best = Math.max(e.streak?.best || 0, person.best, s.current);
    await this.enrollmentModel
      .updateOne(
        { _id: e._id },
        {
          $set: {
            streak: { current: s.current, best, last_day: today, updated_on: today },
          },
        },
      )
      .exec();
    return s.current;
  }

  /** Ids de los cursos del programa. */
  async programEventIds(program: GenOnProgram): Promise<string[]> {
    return (await this.engine.programEvents(program)).map((ev: any) => String(ev._id));
  }

  /** Racha de una persona en el programa (todos sus cursos). */
  async personStreak(
    program: GenOnProgram,
    userId: string,
    now: Date,
    lookbackDays = STREAK_LOOKBACK_DAYS,
  ): Promise<PersonStreak> {
    return (await this.personStreaks(program, [userId], now, lookbackDays)).get(String(userId))!;
  }

  /**
   * Racha de varias personas en el programa: actividades terminadas en
   * cualquier curso del programa y retos superados en cualquiera de sus
   * inscripciones, con los días recuperados y los protectores.
   */
  async personStreaks(
    program: GenOnProgram,
    userIds: string[],
    now: Date,
    /** Días hacia atrás que se leen (el historial de rachas pide más) */
    lookbackDays = STREAK_LOOKBACK_DAYS,
  ): Promise<Map<string, PersonStreak>> {
    const out = new Map<string, PersonStreak>();
    const ids = [...new Set(userIds.map(String))];
    if (!ids.length) return out;
    const cfg = withTriggerDefaults(program.triggers).streak;
    const tz = program.timezone;
    const today = localDate(now, tz);
    const [enrollments, events] = await Promise.all([
      this.enrollmentModel
        .find({ program_id: String(program._id), user_id: { $in: ids }, test: false })
        .exec(),
      this.engine.programEvents(program),
    ]);
    const recent = await this.progressEventModel.collection
      .find(
        {
          type: 'activity_progress',
          to: { $gte: 100 },
          event_id: { $in: events.map((ev: any) => String(ev._id)) },
          user_id: { $in: ids },
          at: { $gte: new Date(now.getTime() - lookbackDays * DAY_MS) },
        },
        { projection: { user_id: 1, at: 1 } },
      )
      .toArray();

    const daysByUser = new Map<string, PersonStreak['days']>();
    const day = (userId: string, at: Date) => {
      const days = daysByUser.get(userId) || new Map();
      daysByUser.set(userId, days);
      const key = localDate(new Date(at), tz);
      const entry = days.get(key) || { activities: 0, challenges: 0 };
      days.set(key, entry);
      return entry;
    };
    for (const r of recent as any[]) day(String(r.user_id), r.at).activities++;
    for (const e of enrollments) {
      for (const c of e.challenges || []) if (c.passed) day(e.user_id, c.at).challenges++;
    }

    const created = (e: GenOnEnrollment) => (e.created_at ? new Date(e.created_at).getTime() : 0);
    for (const userId of ids) {
      const mine = enrollments.filter((e) => e.user_id === userId);
      const days = daysByUser.get(userId) || new Map();
      const bridged = new Set(mine.flatMap((e) => e.streak_bridged || []));
      const shield = applyShields(
        new Map([...days].map(([d, v]) => [d, v.activities])),
        days.keys(),
        bridged,
        today,
        { enabled: cfg.shield_enabled, minActivities: cfg.shield_min_activities, max: cfg.shield_max },
      );
      const shielded = new Set(shield.shielded);
      const state = streakState(days.keys(), [...bridged, ...shielded], today);
      // Con curso foco, la lleva el foco si está activo
      const notFocus = (e: GenOnEnrollment) =>
        program.focus_latest_course && e.focus === false ? 1 : 0;
      const lead =
        mine
          .filter((e) => !e.exited && e.segment === 'active')
          .sort(
            (a, b) =>
              notFocus(a) - notFocus(b) ||
              created(a) - created(b) ||
              String(a._id).localeCompare(String(b._id)),
          )[0] || null;
      out.set(userId, {
        state,
        days,
        bridged,
        shielded,
        shields: shield.shields,
        shieldEarnedToday: shield.earnedToday,
        best: Math.max(state.current, ...mine.map((e) => e.streak?.best || 0)),
        enrollments: mine,
        lead,
        // Solo los de racha: el resto de disparos es de cada curso
        fired: new Set(
          mine.flatMap((e) => (e.fired || []).filter((f) => /^(milestone|risk|recovery):/.test(f))),
        ),
        seen: new Set(mine.flatMap((e) => e.streak_seen || [])),
        riskWeeks: new Set(mine.map((e) => e.streak_risk_week).filter((w): w is string => !!w)),
      });
    }
    return out;
  }

  /**
   * Al estudiar (actividad terminada o reto superado): actualiza la racha y,
   * si hoy alcanzó un hito, envía ya el reconocimiento en vez de esperar a la
   * revisión diaria de mañana (que no lo repite). Lo lleva la inscripción
   * donde estudió si está activa; si no, la que lleva su racha.
   */
  async streakMilestoneNow(
    program: GenOnProgram,
    e: GenOnEnrollment,
    now: Date,
  ): Promise<{ state: StreakState; outcome: DispatchOutcome | null }> {
    const cfg = withTriggerDefaults(program.triggers);
    const person = await this.personStreak(program, e.user_id, now);
    const s = person.state;
    await this.saveStreak(e, person);
    const target = !e.exited && e.segment === 'active' ? e : person.lead;
    if (
      !cfg.streak.enabled ||
      !target ||
      !s.activeToday ||
      !s.start ||
      !cfg.streak.milestones.includes(s.current)
    ) {
      return { state: s, outcome: null };
    }
    const added = await this.enqueue(
      program,
      target,
      [
        {
          key: 'streak_milestone',
          dedupe: milestoneDedupe(s.start, s.current),
          template_key: cfg.streak.milestone_template_key,
          data: { racha: s.current, medalla: medalFor(s.current, cfg.streak.milestones)?.name },
          due_at: now,
          expires_at: new Date(now.getTime() + DAY_MS),
        },
      ],
      now,
      person.fired,
    );
    const fresh = added.length ? await this.enrollmentModel.findById(target._id).exec() : null;
    if (!fresh) return { state: s, outcome: null };
    const outcome = await this.dispatchOne(
      program,
      cfg,
      fresh,
      now,
      now,
      program.mode !== 'live',
      this.courseCache(program, now),
      false,
    );
    return { state: s, outcome };
  }

  // ───────────────────────── Pruebas ─────────────────────────

  /**
   * Qué dispararía hoy para una persona (sin encolar nada): su racha, los
   * disparadores diarios que cumpliría y lo que ya tiene en cola.
   */
  async simulateForUser(program: GenOnProgram, userId: string, eventId: string) {
    const now = new Date();
    const cfg = withTriggerDefaults(program.triggers);
    const sim = await this.engine.simulate(program, userId, eventId);
    const entry = await this.engine.loadCourseCache(program, eventId, now);
    if (!entry) throw new NotFoundException('Curso no encontrado');
    const all = await this.enrollmentModel
      .find({ program_id: String(program._id), event_id: eventId, test: false })
      .exec();
    const saved = all.find((e) => e.user_id === userId);
    const person = (saved ||
      new this.enrollmentModel({
        program_id: String(program._id),
        event_id: eventId,
        user_id: userId,
        organization_id: entry.course.organizationId,
        segment: sim.segment,
        segment_since: now,
        progress: sim.progress,
        test: false,
      })) as GenOnEnrollment;
    // Con el segmento de hoy, aunque la segmentación guardada sea de ayer
    person.segment = sim.segment;
    const enrollments = saved ? all : [...all, person];
    const data = await this.loadDailyData(program, cfg, entry, enrollments, now);
    const candidates = this.dailyCandidates(program, cfg, entry, data, person, now);
    const mine = data.streaks.get(userId) || null;
    const streak = mine
      ? { ...mine.state, shields: mine.shields, shielded: [...mine.shielded].sort() }
      : null;
    return {
      segment: sim.segment,
      streak,
      weekly_activities: data.weekly.get(userId) || 0,
      candidates: candidates.map((c) => ({
        key: c.key,
        step: TRIGGER_STEP[c.key],
        template_key: c.template_key,
        already_sent: (saved?.fired || []).includes(c.dedupe),
        data: c.data,
      })),
      queue: (saved?.queue || []).map((q) => ({
        key: q.key,
        step: TRIGGER_STEP[q.key],
        due_at: q.due_at,
        expires_at: q.expires_at,
      })),
    };
  }

  /**
   * Mensaje de un disparador con los datos reales de la persona; si hoy no
   * se cumple, con datos de ejemplo para poder revisar el texto.
   */
  async buildTriggerMessage(
    program: GenOnProgram,
    userId: string,
    eventId: string,
    key: GenOnTriggerKey,
  ) {
    const now = new Date();
    const cfg = withTriggerDefaults(program.triggers);
    const { course, stats, row } = await this.engine.loadForUser(program, userId, eventId, now);
    const person = await this.engine.resolvePerson(course.organizationId, userId);
    const sim = await this.simulateForUser(program, userId, eventId);
    const ctx = this.context.forPerson(
      program,
      course,
      stats,
      { userId, fullName: person.name, email: person.email, progress: row.course_progress },
      sim.segment,
    );
    const real = sim.candidates.find((c) => c.key === key);
    const sample = !real;
    let data: Record<string, any> = real?.data || {};
    let templateKey = real?.template_key || this.templateFor(cfg, key);

    if (!real) {
      const modules = this.context.modulesOf(course);
      const completedAt = stats.completedAt.get(userId);
      const skippable = program.courses?.[eventId]?.skippable_activity_ids || [];
      const video = course.activities.find((a) => skippable.includes(a.id)) || null;
      const review = this.context.reviewActivityFor(
        course,
        completedAt,
        program.challenge?.num_questions || 3,
      );
      data = {
        modulo: modules[0]?.name || course.eventName,
        siguiente_modulo: modules[1]?.name || 'el cierre del curso',
        percentil: 70,
        actividades_semana: 2,
        hito: 'el 50 % del curso',
        faltan_hito: 1,
        racha: sim.streak?.current || 3,
        medalla: medalFor(sim.streak?.current || 3, cfg.streak.milestones)?.name || 'bronce',
        ultima_actividad: review?.name || course.activities[0]?.name || 'tu última actividad',
        ...(key === 'video_challenge' && video
          ? {
              video: video.name,
              video_id: video.id,
              min_video: this.context.minutesFor(program, eventId, video),
              url_suffix: `${course.organizationId}/activitydetail/${video.id}`,
            }
          : {}),
      };
      if (key === 'video_challenge' && !video) {
        throw new BadRequestException(
          'Marca al menos un video como saltable en "Cursos y retos" para probar el reto del video.',
        );
      }
      if (key === 'weekly_social') templateKey = cfg.weekly_social.above_template_key;
    }
    const { url_suffix, video_id, ...overrides } = data;
    return {
      sample,
      segment: sim.segment,
      progress: row.course_progress,
      organizationId: course.organizationId,
      templateKey,
      values: { ...ctx.values, ...overrides },
      urlSuffix: url_suffix || ctx.urlSuffix,
      actionData: video_id ? { video_id } : undefined,
    };
  }

  async previewTrigger(
    program: GenOnProgram,
    userId: string,
    eventId: string,
    key: GenOnTriggerKey,
  ) {
    const msg = await this.buildTriggerMessage(program, userId, eventId, key);
    const template = await this.templates.byKey(msg.templateKey);
    if (!template) throw new NotFoundException(`No existe la plantilla "${msg.templateKey}"`);
    const body = template.approved?.body || template.body;
    const buttons = template.approved?.buttons || template.buttons;
    return {
      step: TRIGGER_STEP[key],
      sample: msg.sample,
      template_key: template.key,
      template_status: template.meta_status,
      approved: Boolean(template.approved),
      text: renderText(body, msg.values),
      buttons: buttons.map((b) => b.text),
      missing: extractVariables(body).filter(
        (v) => msg.values[v] === null || msg.values[v] === undefined || msg.values[v] === '',
      ),
    };
  }

  async sendTriggerTest(
    program: GenOnProgram,
    userId: string,
    eventId: string,
    key: GenOnTriggerKey,
    to: string,
  ) {
    const msg = await this.buildTriggerMessage(program, userId, eventId, key);
    const result = await this.engine.sendTestTemplate(program, {
      userId,
      eventId,
      organizationId: msg.organizationId,
      // El reto de los botones (racha, video) se arma como en un activo
      segment: msg.segment,
      progress: msg.progress,
      lastStepKey: null,
      lastStepDay: null,
      templateKey: msg.templateKey,
      values: msg.values,
      urlSuffix: msg.urlSuffix,
      to,
      actionData: msg.actionData,
    });
    return { ...result, sample: msg.sample };
  }

  /**
   * Envía de verdad el disparador a la persona (botón "Enviar a la persona").
   * Solo si hoy se cumple: con datos de ejemplo le llegaría algo falso.
   */
  async sendTriggerReal(
    program: GenOnProgram,
    userId: string,
    eventId: string,
    key: GenOnTriggerKey,
  ) {
    const msg = await this.buildTriggerMessage(program, userId, eventId, key);
    if (msg.sample) {
      throw new BadRequestException(
        'Hoy este disparador no se cumple para la persona: el mensaje llevaría datos de ejemplo. Usa "Enviar a mi teléfono" para verlo.',
      );
    }
    return this.engine.sendRealTemplate(program, {
      userId,
      eventId,
      templateKey: msg.templateKey,
      values: msg.values,
      urlSuffix: msg.urlSuffix,
      step: TRIGGER_STEP[key],
      actionData: msg.actionData,
    });
  }

  templateFor(cfg: GenOnTriggersConfig, key: GenOnTriggerKey): string {
    switch (key) {
      case 'module_completed':
        return cfg.module_completed.template_key;
      case 'weekly_social':
        return cfg.weekly_social.above_template_key;
      case 'video_challenge':
        return cfg.video_challenge.template_key;
      case 'streak_milestone':
        return cfg.streak.milestone_template_key;
      case 'streak_risk':
        return cfg.streak.risk_template_key;
      case 'streak_recovery':
        return cfg.streak.recovery_template_key;
      case 'exam_reminder':
        return cfg.exam_reminder.template_key;
      case 'certificate':
        return cfg.certificate.template_key;
    }
  }
}
