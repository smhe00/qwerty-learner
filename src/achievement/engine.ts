import { isLongTermMastered } from '@/learn/mastery'
import { idDictionaryMap } from '@/resources/dictionary'
import { wordListFetcher } from '@/utils/wordListFetcher'
import {
  type AchievementDefinition,
  achievementById,
  achievementDefinitions,
} from '@/resources/achievementCulture'
import { db } from '@/utils/db/core'
import {
  SUPPORTED_WORD_METRICS,
  conditionSatisfied,
  evaluatePreviousWordMetric,
  evaluateWordMetric,
} from './evaluator'
import {
  SUPPORTED_EVENT_METRICS,
  evaluateVoluntaryContinueAttempt,
} from './event-evaluator'
import {
  SUPPORTED_SESSION_METRICS,
  evaluateSessionMetric,
} from './session-evaluator'
import { evaluateLongTermMasteredWordCount } from './state-evaluator'
import {
  SUPPORTED_UNIT_METRICS,
  evaluateChapterLongTermMasteryRatio,
  evaluateNewUnitLearnStarted,
} from './unit-evaluator'
import { compactAchievementEvent } from './storage-retention'
import { achievementAttemptEventIds } from './attempt-event-id'
import { achievementEvidenceSatisfied, countEvidenceDays } from './eligibility'
import { planAchievementAwards } from './award-pacing'
import type {
  AchievementEventRecord,
  AchievementStateRecord,
  AchievementUnlock,
  PendingAchievementAward,
} from './types'

type AchievementCandidate = {
  achievement: AchievementDefinition
  value: number
}

function isLiveLearnRecord(record: {
  sourceMode?: 'typing' | 'learn'
}): boolean {
  return record.sourceMode === 'learn'
}

function p0WordAchievements(): AchievementDefinition[] {
  return achievementDefinitions.filter(
    (achievement) =>
      achievement.enabled &&
      achievement.presentation.rollout === 'p0' &&
      (
        SUPPORTED_WORD_METRICS.has(achievement.condition.metric) ||
        SUPPORTED_UNIT_METRICS.has(achievement.condition.metric)
      ),
  )
}

function p0SessionAchievements(): AchievementDefinition[] {
  return achievementDefinitions.filter(
    (achievement) =>
      achievement.enabled &&
      achievement.presentation.rollout === 'p0' &&
      SUPPORTED_SESSION_METRICS.has(achievement.condition.metric),
  )
}

function p0EventAchievements(): AchievementDefinition[] {
  return achievementDefinitions.filter(
    (achievement) =>
      achievement.enabled &&
      achievement.presentation.rollout === 'p0' &&
      SUPPORTED_EVENT_METRICS.has(achievement.condition.metric),
  )
}

const PENDING_EVENT_ID = 'achievement:pending'

async function persistEventAndUnlocks(
  event: AchievementEventRecord,
  candidates: AchievementCandidate[],
): Promise<AchievementUnlock[]> {
  return db.transaction(
    'rw',
    db.achievementEvents,
    db.achievementStates,
    async () => {
      const duplicate = await db.achievementEvents.get(event.eventId)
      if (duplicate) return []

      // Both the evidence and delayed grant queue are part of the existing
      // S1-owned V4 ledger. No localStorage fallback or data migration.
      const [queueEvent, unlockedStates] = await Promise.all([
        db.achievementEvents.get(PENDING_EVENT_ID),
        db.achievementStates.toArray(),
      ])
      const newlyQualified: PendingAchievementAward[] = candidates.map(
        ({ achievement, value }) => ({
          achievementId: achievement.id,
          firstTriggerEventId: event.eventId,
          triggeredAt: event.occurredAt,
          metricValue: value,
          sourceRecordId: event.sourceRecordId ?? event.sourceRecordIds?.at(-1),
          sessionId: event.sessionId,
        }),
      )
      const plan = planAchievementAwards({
        now: event.occurredAt,
        unlockedStates,
        pending: queueEvent?.pendingAwards ?? [],
        newlyQualified,
      })
      const unlocks: AchievementUnlock[] = []
      const unlockedAchievementIds: string[] = []
      if (plan.awarded) {
        const award = plan.awarded
        const achievement = achievementById.get(award.achievementId)
        if (!achievement) throw new Error('Missing achievement definition for queued award')
        const state: AchievementStateRecord = {
          achievementId: award.achievementId,
          unlockedAt: event.occurredAt,
          firstTriggerEventId: award.firstTriggerEventId,
          sourceRecordId: award.sourceRecordId,
          sessionId: award.sessionId,
        }
        await db.achievementStates.add(state)
        unlockedAchievementIds.push(award.achievementId)
        unlocks.push({ achievement, state, metricValue: award.metricValue })
      }

      if (plan.waiting.length > 0) {
        await db.achievementEvents.put({
          eventId: PENDING_EVENT_ID,
          eventType: 'unlock_queue',
          origin: 'live',
          occurredAt: event.occurredAt,
          dict: event.dict,
          metricValues: {},
          unlockedAchievementIds: [],
          pendingAwards: plan.waiting,
        })
      } else if (queueEvent) {
        await db.achievementEvents.delete(PENDING_EVENT_ID)
      }
      await db.achievementEvents.add(compactAchievementEvent({
        ...event,
        unlockedAchievementIds,
      }))

      return unlocks
    },
  )
}

/**
 * Processes exactly one newly persisted Learn WordRecord.
 *
 * This is intentionally live-only. There is no history replay path here:
 * imported/restored WordRecords must not retroactively mint achievements.
 * Historical records are read only as evidence for a new live event.
 */
export async function processLiveLearnWordRecord(
  sourceRecordId: number,
  options: { sessionId?: string } = {},
): Promise<AchievementUnlock[]> {
  if (!Number.isInteger(sourceRecordId) || sourceRecordId <= 0) return []

  const current = await db.wordRecords.get(sourceRecordId)
  if (!current || !isLiveLearnRecord(current)) return []
  const identity = achievementAttemptEventIds('word', sourceRecordId, current)
  const eventId = identity.primary
  // Old installs may have numeric "word:N" keys even for UUID-backed
  // attempts. Both forms are tested to preserve live-only idempotence.
  for (const candidate of identity.all) {
    if (await db.achievementEvents.get(candidate)) return []
  }

  const dictionary = idDictionaryMap[current.dict]
  const dictionaryWords = dictionary
    ? await wordListFetcher(dictionary.url).catch(() => [])
    : []

  // User-window metrics span dictionaries; word-scoped evaluators explicitly
  // isolate current dict+word so cross-library homographs cannot leak state.
  const [records, existingStates] = await Promise.all([
    db.wordRecords.toArray(),
    db.achievementStates.toArray(),
  ])
  const completedIds = new Set(existingStates.map(state => state.achievementId))

  const values = new Map<string, number>()
  const candidates: AchievementCandidate[] = []
  const throughCurrent = records.filter((record) =>
    record.sourceMode === 'learn' &&
    (record.timeStamp < current.timeStamp ||
      (record.timeStamp === current.timeStamp && (record.id ?? 0) <= sourceRecordId)),
  )
  const beforeCurrent = throughCurrent.filter((record) => record.id !== sourceRecordId)

  for (const achievement of p0WordAchievements()) {
    // Lifetime achievements do not need rescoring after a verified unlock.
    // This avoids re-sorting thousands of historic word attempts per keystroke.
    if (completedIds.has(achievement.id)) continue
    const value =
      achievement.condition.metric === 'new_unit_learn_started'
        ? evaluateNewUnitLearnStarted({
            current,
            records,
            dictionaryWords,
          })
        : evaluateWordMetric(achievement.condition, {
            current,
            records,
            now: current.timeStamp,
          })
    if (value === null) continue
    values.set(achievement.condition.metric, value)

    const previousValue =
      achievement.condition.metric === 'new_unit_learn_started'
        ? 0
        : evaluatePreviousWordMetric(
            achievement.condition,
            {
              current,
              records,
              now: current.timeStamp,
            },
          )
    const crossedThreshold =
      conditionSatisfied(achievement.condition, value) &&
      achievementEvidenceSatisfied(achievement.condition, throughCurrent, dictionaryWords, current.dict) &&
      (previousValue === null ||
        !conditionSatisfied(achievement.condition, previousValue) ||
        !achievementEvidenceSatisfied(achievement.condition, beforeCurrent, dictionaryWords, current.dict))

    if (crossedThreshold) {
      candidates.push({ achievement, value })
    }
  }

  if (options.sessionId) {
    const eventHistory = await db.achievementEvents.toArray()
    const intents = eventHistory
      .filter(
        (event) =>
          event.eventType === 'continue_intent' &&
          event.dict === current.dict &&
          event.sessionId !== undefined,
      )
      .sort((left, right) => right.occurredAt - left.occurredAt)
    const intent = intents[0]

    if (intent?.sessionId) {
      for (const achievement of p0EventAchievements()) {
        if (
          achievement.condition.metric !==
          'voluntary_continue_after_session'
        ) {
          continue
        }

        const value = evaluateVoluntaryContinueAttempt({
          intentAt: intent.occurredAt,
          completedSessionId: intent.sessionId,
          currentSessionId: options.sessionId,
          attemptAt: current.timeStamp,
        })
        values.set(achievement.condition.metric, value)
        const minContinueDays = Number(achievement.condition.constraints.minContinueDays ?? 1)
        if (conditionSatisfied(achievement.condition, value) &&
            countEvidenceDays(eventHistory, achievement.condition.metric,
              current.timeStamp, value > 0) >= minContinueDays) {
          candidates.push({ achievement, value })
        }
      }
    }
  }

  const event: AchievementEventRecord = {
    eventId,
    eventType: 'word_attempt',
    origin: 'live',
    sourceRecordId,
    sessionId: options.sessionId,
    occurredAt: current.timeStamp,
    dict: current.dict,
    word: current.word,
    metricValues: Object.fromEntries(values),
    unlockedAchievementIds: [],
  }

  return persistEventAndUnlocks(event, candidates)
}

export async function processLiveLearnSessionCompletion(input: {
  sessionId: string
  dict: string
  sourceRecordIds: number[]
  completedAt: number
  recommendedGoalCompleted?: boolean
}): Promise<AchievementUnlock[]> {
  if (!input.sessionId || input.sourceRecordIds.length === 0) return []

  const eventId = `session:${input.sessionId}:completed`
  const alreadyProcessed = await db.achievementEvents.get(eventId)
  if (alreadyProcessed) return []

  const sourceRecordIds = [...new Set(input.sourceRecordIds)].filter(
    (id) => Number.isInteger(id) && id > 0,
  )
  if (sourceRecordIds.length === 0) return []

  const records = (
    await db.wordRecords.bulkGet(sourceRecordIds)
  ).filter(
    (record): record is NonNullable<typeof record> =>
      record !== undefined && isLiveLearnRecord(record),
  )
  if (records.length === 0) return []

  const values = new Map<string, number>()
  const candidates: AchievementCandidate[] = []
  const eventHistory = await db.achievementEvents.toArray()

  for (const achievement of p0SessionAchievements()) {
    const value = evaluateSessionMetric(achievement.condition, {
      records,
      recommendedGoalCompleted: input.recommendedGoalCompleted,
    })
    if (value === null) continue
    values.set(achievement.condition.metric, value)
    const minGoalDays = Number(achievement.condition.constraints.minGoalDays ?? 1)
    if (conditionSatisfied(achievement.condition, value) &&
        countEvidenceDays(eventHistory, achievement.condition.metric,
          input.completedAt, value > 0) >= minGoalDays) {
      candidates.push({ achievement, value })
    }
  }

  const event: AchievementEventRecord = {
    eventId,
    eventType: 'session_completed',
    origin: 'live',
    sourceRecordIds,
    sessionId: input.sessionId,
    occurredAt: input.completedAt,
    dict: input.dict,
    metricValues: Object.fromEntries(values),
    unlockedAchievementIds: [],
  }

  return persistEventAndUnlocks(event, candidates)
}


export async function recordVoluntaryContinueIntent(input: {
  completedSessionId: string
  dict: string
  occurredAt: number
}): Promise<void> {
  if (!input.completedSessionId) return

  const eventId = `continue:${input.completedSessionId}`
  await db.transaction('rw', db.achievementEvents, async () => {
    const existing = await db.achievementEvents.get(eventId)
    if (existing) return

    const event: AchievementEventRecord = {
      eventId,
      eventType: 'continue_intent',
      origin: 'live',
      sessionId: input.completedSessionId,
      occurredAt: input.occurredAt,
      dict: input.dict,
      metricValues: {
        voluntary_continue_intent: 1,
      },
      unlockedAchievementIds: [],
    }
    await db.achievementEvents.add(compactAchievementEvent(event))
  })
}

export async function processLiveLongTermMasteryCrossing(input: {
  sourceRecordId: number
  dict: string
  word: string
  occurredAt: number
}): Promise<AchievementUnlock[]> {
  if (
    !Number.isInteger(input.sourceRecordId) ||
    input.sourceRecordId <= 0
  ) {
    return []
  }

  const evidence = await db.wordRecords.get(input.sourceRecordId)
  if (!evidence || evidence.dict !== input.dict ||
      evidence.word !== input.word) return []
  const identity = achievementAttemptEventIds(
    'mastery', input.sourceRecordId, evidence)
  const eventId = identity.primary
  for (const candidate of identity.all) {
    if (await db.achievementEvents.get(candidate)) return []
  }

  const states = await db.reviewWordStates.toArray()
  const masteredCount =
    evaluateLongTermMasteredWordCount(states)
  const sameWordMasteredCount = states.filter(
    (state) =>
      state.word === input.word && isLongTermMastered(state),
  ).length
  const previousMasteredCount =
    masteredCount - (sameWordMasteredCount === 1 ? 1 : 0)

  const candidates: AchievementCandidate[] = []
  const metricValues: Record<string, number> = {
    long_term_mastered_word_count: masteredCount,
  }

  const dictionary = idDictionaryMap[input.dict]
  const dictionaryWords = dictionary
    ? await wordListFetcher(dictionary.url).catch(() => [])
    : []
  const chapterMasteryRatio =
    dictionaryWords.length > 0
      ? evaluateChapterLongTermMasteryRatio({
          word: input.word,
          dictionaryWords,
          states,
        })
      : null
  if (chapterMasteryRatio !== null) {
    metricValues.chapter_long_term_mastery_ratio =
      chapterMasteryRatio
  }

  for (const achievement of achievementDefinitions) {
    if (
      !achievement.enabled ||
      achievement.presentation.rollout !== 'p0'
    ) {
      continue
    }

    if (
      achievement.condition.metric ===
      'long_term_mastered_word_count'
    ) {
      if (
        conditionSatisfied(achievement.condition, masteredCount) &&
        !conditionSatisfied(
          achievement.condition,
          previousMasteredCount,
        )
      ) {
        candidates.push({
          achievement,
          value: masteredCount,
        })
      }
      continue
    }

    if (
      achievement.condition.metric ===
        'chapter_long_term_mastery_ratio' &&
      chapterMasteryRatio !== null &&
      conditionSatisfied(
        achievement.condition,
        chapterMasteryRatio,
      )
    ) {
      candidates.push({
        achievement,
        value: chapterMasteryRatio,
      })
    }
  }

  const event: AchievementEventRecord = {
    eventId,
    eventType: 'word_mastered',
    origin: 'live',
    sourceRecordId: input.sourceRecordId,
    occurredAt: input.occurredAt,
    dict: input.dict,
    word: input.word,
    metricValues,
    unlockedAchievementIds: [],
  }

  return persistEventAndUnlocks(event, candidates)
}
