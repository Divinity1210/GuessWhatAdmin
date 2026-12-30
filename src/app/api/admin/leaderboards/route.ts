import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase";
import { compareOptionRank, fetchAllRows } from "@/lib/supabase-pagination";

type PrizeTier = {
  rank_from: number;
  rank_to: number;
  amount: number;
};

type ArchivedAnswerItem = {
  question_id: string;
  option_id: string;
  response_ms?: number;
};

type ArchivedAttemptDetail = {
  entry_id?: string;
  session_id?: string;
  attempt_number?: number;
  questions_answered?: number;
  total_score?: number;
  total_response_ms?: number;
  final_rank?: number | null;
  answers?: ArchivedAnswerItem[];
  completed_at?: string;
};

type CalculationStep = {
  questionNumber: number;
  questionId: string;
  questionTitle: string;
  category: string;
  pickedOptionId: string;
  pickedOptionLabel: string;
  optionTotalPicks: number;
  optionPercentage: number;
  consensusRank: number;
  pointsAwarded: number;
  responseMs: number;
};

const DEFAULT_36_STRUCTURE: PrizeTier[] = [
  { rank_from: 1, rank_to: 1, amount: 100000 },
  { rank_from: 2, rank_to: 2, amount: 50000 },
  { rank_from: 3, rank_to: 3, amount: 20000 },
  { rank_from: 4, rank_to: 36, amount: 10000 },
];

function getPrizeForRank(rank: number, structure: PrizeTier[]): number {
  for (const tier of structure) {
    if (rank >= Number(tier.rank_from) && rank <= Number(tier.rank_to)) {
      return Number(tier.amount ?? 0);
    }
  }
  return 0;
}

export async function GET(req: NextRequest) {
  try {
    const supabase = createServiceClient();
    const { searchParams } = new URL(req.url);
    const requestedSessionId = searchParams.get("sessionId") || "";
    const searchQuery = (searchParams.get("q") || "").trim().toLowerCase();

    const { data: sessions } = await supabase
      .from("game_sessions")
      .select("*")
      .order("starts_at", { ascending: false });

    const allSessions = sessions ?? [];
    if (allSessions.length === 0) {
      return NextResponse.json({
        sessions: [],
        activeSession: null,
        leaderboard: [],
      });
    }

    // Pick requested session, or active session, or most recent session
    const targetSession =
      allSessions.find((s) => s.id === requestedSessionId) ??
      allSessions.find((s) => s.status === "active") ??
      allSessions[0];

    const sessionId = targetSession.id;

    // Fetch ONLY this session's entries, answers, and archived replays with full pagination
    // so PostgREST's 1,000-row cap never drops answers or replay attempts.
    const [
      sessionEntries,
      sessionAnswers,
      sessionArchivedLogs,
      { data: questions },
      { data: sessionQuestions },
      profiles,
      { data: disputeSetting },
    ] = await Promise.all([
      fetchAllRows((from, to) =>
        supabase
          .from("session_entries")
          .select("*")
          .eq("session_id", sessionId)
          .order("joined_at", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to)
      ),
      fetchAllRows((from, to) =>
        supabase
          .from("answers")
          .select("*")
          .eq("session_id", sessionId)
          .order("answered_at", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to)
      ),
      fetchAllRows((from, to) =>
        supabase
          .from("audit_logs")
          .select("id, actor_id, target_id, detail, created_at")
          .eq("action", "gameplay_attempt_archived")
          .eq("target_id", sessionId)
          .order("created_at", { ascending: false })
          .order("id", { ascending: false })
          .range(from, to)
      ),
      supabase
        .from("questions")
        .select("id, title, category, type, question_options(id, label, position, media_url)"),
      supabase
        .from("session_questions")
        .select("session_id, question_id, position")
        .eq("session_id", sessionId)
        .order("position", { ascending: true }),
      fetchAllRows((from, to) =>
        supabase
          .from("profiles")
          .select("id, username, full_name, state, gender")
          .order("id", { ascending: true })
          .range(from, to)
      ),
      supabase
        .from("app_settings")
        .select("key, value")
        .eq("key", `leaderboard_disputes_${sessionId}`)
        .maybeSingle(),
    ]);

    const profileMap = new Map<
      string,
      { username: string; fullName: string; state: string; gender: string }
    >();
    for (const p of profiles ?? []) {
      profileMap.set(p.id, {
        username: p.username || "player",
        fullName: p.full_name || p.username || "Player",
        state: p.state || "Nigeria",
        gender: p.gender || "Unspecified",
      });
    }

    // Lookup dispute statuses for this session
    const disputeMap: Record<string, { status: string; note?: string; updatedAt?: string }> =
      ((disputeSetting?.value as {
        disputes?: Record<string, { status: string; note?: string; updatedAt?: string }>;
      })?.disputes ??
        (disputeSetting?.value as Record<
          string,
          { status: string; note?: string; updatedAt?: string }
        >) ??
        {});

    const isLatestUnique =
      (targetSession.scoring_mode ?? "latest_unique") !== "legacy_best_all_votes";

    // Build question and option consensus rankings for this session.
    // In `latest_unique` mode (Season 3+), count strictly 1 vote per player (`answers` only).
    // In `legacy_best_all_votes` mode (Seasons 1, 2, 2B), include archived replay answers.
    const optionPickCounts = new Map<string, number>();
    const optionTimeMs = new Map<string, number>();
    const questionTotalPicks = new Map<string, number>();

    for (const a of sessionAnswers) {
      optionPickCounts.set(a.option_id, (optionPickCounts.get(a.option_id) ?? 0) + 1);
      optionTimeMs.set(a.option_id, (optionTimeMs.get(a.option_id) ?? 0) + Number(a.response_ms ?? 0));
      questionTotalPicks.set(a.question_id, (questionTotalPicks.get(a.question_id) ?? 0) + 1);
    }

    let archivedAnswerCount = 0;
    if (!isLatestUnique) {
      for (const log of sessionArchivedLogs) {
        const d = (log.detail ?? {}) as ArchivedAttemptDetail;
        if (Array.isArray(d.answers)) {
          for (const ans of d.answers) {
            if (ans.option_id && ans.question_id) {
              optionPickCounts.set(
                ans.option_id,
                (optionPickCounts.get(ans.option_id) ?? 0) + 1
              );
              optionTimeMs.set(
                ans.option_id,
                (optionTimeMs.get(ans.option_id) ?? 0) + Number(ans.response_ms ?? 0)
              );
              questionTotalPicks.set(
                ans.question_id,
                (questionTotalPicks.get(ans.question_id) ?? 0) + 1
              );
              archivedAnswerCount += 1;
            }
          }
        }
      }
    }

    const questionMeta = new Map<
      string,
      {
        id: string;
        title: string;
        category: string;
        type: string;
        totalPicks: number;
      }
    >();
    const optionConsensus = new Map<
      string,
      {
        optionId: string;
        label: string;
        questionId: string;
        picks: number;
        percentage: number;
        consensusRank: number;
        pointsAwarded: number;
      }
    >();

    for (const q of questions ?? []) {
      const totalQ = questionTotalPicks.get(q.id) ?? 0;
      questionMeta.set(q.id, {
        id: q.id,
        title: q.title,
        category: q.category || "General",
        type: q.type || "text",
        totalPicks: totalQ,
      });

      const opts = [...(q.question_options ?? [])].sort(
        (a: { position: number }, b: { position: number }) => a.position - b.position
      );
      const ranked = [...opts].sort((a, b) =>
        compareOptionRank(a, b, (id) => ({
          count: optionPickCounts.get(id) ?? 0,
          totalMs: optionTimeMs.get(id) ?? 0,
        }))
      );

      ranked.forEach((opt, idx) => {
        const picks = optionPickCounts.get(opt.id) ?? 0;
        const pct = totalQ > 0 ? Number(((picks / totalQ) * 100).toFixed(1)) : 0;
        optionConsensus.set(opt.id, {
          optionId: opt.id,
          label: opt.label,
          questionId: q.id,
          picks,
          percentage: pct,
          consensusRank: idx + 1,
          pointsAwarded: Math.max(10 - idx, 1),
        });
      });
    }

    // Order of questions in this session
    const sqOrder = new Map<string, number>();
    for (const sq of sessionQuestions ?? []) {
      if (sq.session_id === sessionId) {
        sqOrder.set(sq.question_id, sq.position);
      }
    }

    const buildBreakdownFromAnswerList = (
      rawList: { question_id: string; option_id: string; response_ms?: number }[]
    ): CalculationStep[] => {
      const steps: CalculationStep[] = rawList.map((ans, idx) => {
        const q = questionMeta.get(ans.question_id);
        const opt = optionConsensus.get(ans.option_id);
        return {
          questionNumber: sqOrder.get(ans.question_id) ?? idx + 1,
          questionId: ans.question_id,
          questionTitle: q?.title || "Question",
          category: q?.category || "General",
          pickedOptionId: ans.option_id,
          pickedOptionLabel: opt?.label || "Selected Option",
          optionTotalPicks: opt?.picks ?? 1,
          optionPercentage: opt?.percentage ?? 0,
          consensusRank: opt?.consensusRank ?? 1,
          pointsAwarded: opt?.pointsAwarded ?? 1,
          responseMs: Number(ans.response_ms ?? 0),
        };
      });
      return steps.sort((a, b) => a.questionNumber - b.questionNumber);
    };

    // Group live answers by entry_id
    const answersByEntry = new Map<string, CalculationStep[]>();
    const rawAnswersByEntry = new Map<
      string,
      { question_id: string; option_id: string; response_ms?: number }[]
    >();

    for (const ans of sessionAnswers) {
      const list = rawAnswersByEntry.get(ans.entry_id) ?? [];
      list.push(ans);
      rawAnswersByEntry.set(ans.entry_id, list);
    }
    for (const [entryId, list] of rawAnswersByEntry.entries()) {
      answersByEntry.set(entryId, buildBreakdownFromAnswerList(list));
    }

    const structure: PrizeTier[] =
      Array.isArray(targetSession.prize_structure) && targetSession.prize_structure.length > 0
        ? (targetSession.prize_structure as PrizeTier[])
        : DEFAULT_36_STRUCTURE;

    const computedRows = sessionEntries
      .map((e) => {
        const currentBreakdown = answersByEntry.get(e.id) ?? [];
        const currentScore =
          currentBreakdown.length > 0
            ? currentBreakdown.reduce((sum, b) => sum + b.pointsAwarded, 0)
            : Number(e.total_score ?? 0);
        const currentTimeMs =
          currentBreakdown.length > 0
            ? currentBreakdown.reduce((sum, b) => sum + b.responseMs, 0)
            : Number(e.total_response_ms ?? 0);

        // Inspect all archived attempts for this player in this session
        const playerArchivedLogs = sessionArchivedLogs.filter((l) => {
          const d = (l.detail ?? {}) as ArchivedAttemptDetail;
          return d.entry_id === e.id || l.actor_id === e.user_id;
        });

        type CandidateAttempt = {
          score: number;
          totalTimeMs: number;
          breakdown: CalculationStep[];
          guessesCount: number;
          isFromArchive: boolean;
          srcPrio: number;
        };

        const candidates: CandidateAttempt[] = [];

        if (!isLatestUnique) {
          for (const log of playerArchivedLogs) {
            const d = (log.detail ?? {}) as ArchivedAttemptDetail;
            const hasArchAnswers = Array.isArray(d.answers) && d.answers.length > 0;
            const archBreakdown = hasArchAnswers
              ? buildBreakdownFromAnswerList(d.answers!)
              : currentBreakdown;
            const dynScore =
              archBreakdown.length > 0
                ? archBreakdown.reduce((sum, b) => sum + b.pointsAwarded, 0)
                : 0;
            // Always use live dynamic crowd-consensus score when answers exist so scores move up OR down as votes change
            const bestArchScore = hasArchAnswers ? dynScore : Number(d.total_score ?? dynScore);
            const dynTimeMs =
              archBreakdown.length > 0
                ? archBreakdown.reduce((sum, b) => sum + b.responseMs, 0)
                : 0;
            const archTimeMs = Number(d.total_response_ms || dynTimeMs || 0);

            if (bestArchScore > 0) {
              candidates.push({
                score: bestArchScore,
                totalTimeMs: archTimeMs,
                breakdown: archBreakdown,
                guessesCount: Number(d.questions_answered ?? (archBreakdown.length || 10)),
                isFromArchive: true,
                srcPrio: 1,
              });
            }
          }
        }

        if (currentBreakdown.length > 0) {
          candidates.push({
            score: currentScore,
            totalTimeMs: currentTimeMs,
            breakdown: currentBreakdown,
            guessesCount: currentBreakdown.length,
            isFromArchive: false,
            srcPrio: 2,
          });
        } else if (!isLatestUnique && playerArchivedLogs.length === 0 && Number(e.total_score ?? 0) > 0) {
          candidates.push({
            score: Number(e.total_score ?? 0),
            totalTimeMs: Number(e.total_response_ms ?? 0),
            breakdown: [],
            guessesCount: e.completed_at ? 10 : 0,
            isFromArchive: false,
            srcPrio: 3,
          });
        }

        if (candidates.length === 0) {
          return null;
        }

        // Match SQL RPC `recalculate_session_leaderboard`: highest score, lowest time, archive prio
        candidates.sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          if (a.totalTimeMs !== b.totalTimeMs) return a.totalTimeMs - b.totalTimeMs;
          return a.srcPrio - b.srcPrio;
        });

        const bestAttempt = candidates[0];

        const attemptsCount =
          playerArchivedLogs.length + (currentBreakdown.length > 0 ? 1 : 0);

        const prof = profileMap.get(e.user_id) ?? {
          username: "player",
          fullName: "Player",
          state: "Nigeria",
          gender: "Unspecified",
        };

        const disp = disputeMap[e.id] || disputeMap[e.user_id] || {
          status: "Clear",
          note: "",
        };

        return {
          entryId: e.id,
          userId: e.user_id,
          username: prof.username,
          fullName: prof.fullName,
          state: prof.state,
          gender: prof.gender,
          storedRank: e.final_rank ?? null,
          score: bestAttempt.score,
          latestScore: currentBreakdown.length > 0 ? currentScore : bestAttempt.score,
          latestTimeMs: currentBreakdown.length > 0 ? currentTimeMs : bestAttempt.totalTimeMs,
          attemptsCount: Math.max(1, attemptsCount),
          isBestFromPriorAttempt:
            bestAttempt.isFromArchive && currentScore > 0 && bestAttempt.score > currentScore,
          storedScore: e.total_score ?? null,
          totalTimeMs: bestAttempt.totalTimeMs,
          guessesSubmitted: bestAttempt.guessesCount,
          joinedAt: e.joined_at,
          completedAt: e.completed_at || e.joined_at,
          disputeStatus: disp.status || "Clear",
          disputeNote: disp.note || "",
          calculationBreakdown: bestAttempt.breakdown,
          storedPrize: Number(e.prize_awarded ?? 0),
        };
      })
      .filter((row): row is NonNullable<typeof row> => row !== null);

    // Sort matching SQL RPC: Best Score DESC, Best Total Time (ms) ASC, joined_at ASC, entry_id ASC
    computedRows.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.totalTimeMs !== b.totalTimeMs) return a.totalTimeMs - b.totalTimeMs;
      const joinedDiff = new Date(a.joinedAt).getTime() - new Date(b.joinedAt).getTime();
      if (joinedDiff !== 0) return joinedDiff;
      return a.entryId.localeCompare(b.entryId);
    });

    const leaderboard = computedRows
      .map((row, idx) => {
        const liveRank = idx + 1;
        const rankDelta =
          row.storedRank != null ? row.storedRank - liveRank : 0;
        const allocatedPrize = getPrizeForRank(liveRank, structure);

        return {
          ...row,
          rank: liveRank,
          rankDelta,
          allocatedPrize,
        };
      })
      .filter((r) => {
        if (!searchQuery) return true;
        return (
          r.username.toLowerCase().includes(searchQuery) ||
          r.fullName.toLowerCase().includes(searchQuery) ||
          r.state.toLowerCase().includes(searchQuery)
        );
      });

    return NextResponse.json({
      sessions: allSessions.map((s) => ({
        id: s.id,
        name: s.name,
        status: s.status,
        startsAt: s.starts_at,
        endsAt: s.ends_at,
        prizePool: Number(s.prize_pool ?? 0),
      })),
      activeSession: {
        id: targetSession.id,
        name: targetSession.name,
        status: targetSession.status,
        startsAt: targetSession.starts_at,
        endsAt: targetSession.ends_at,
        prizePool: Number(targetSession.prize_pool ?? 0),
      },
      summary: {
        totalParticipants: computedRows.length,
        totalGuessesInSession: sessionAnswers.length + archivedAnswerCount,
        disputedCount: computedRows.filter((r) => r.disputeStatus !== "Clear").length,
        topScore: computedRows[0]?.score ?? 0,
        multiAttemptPlayersCount: computedRows.filter((r) => r.attemptsCount > 1).length,
      },
      leaderboard,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to load leaderboard" },
      { status: 500 }
    );
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const supabase = createServiceClient();
    const body = await req.json();
    const { sessionId, action, entryId, disputeStatus, disputeNote } = body;

    if (!sessionId) {
      return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
    }

    if (action === "update_dispute" && entryId) {
      const disputeKey = `leaderboard_disputes_${sessionId}`;
      const { data: existing } = await supabase
        .from("app_settings")
        .select("value")
        .eq("key", disputeKey)
        .maybeSingle();

      const currentMap =
        ((existing?.value as { disputes?: Record<string, unknown> })?.disputes ??
          (existing?.value as Record<string, unknown>) ??
          {}) as Record<string, { status: string; note?: string; updatedAt: string }>;

      currentMap[entryId] = {
        status: disputeStatus || "Under Investigation",
        note: disputeNote || "",
        updatedAt: new Date().toISOString(),
      };

      await supabase.from("app_settings").upsert({
        key: disputeKey,
        value: { disputes: currentMap },
        updated_at: new Date().toISOString(),
      });

      return NextResponse.json({ ok: true });
    }

    if (action === "recalculate_and_publish") {
      // Delegate to the single atomic Postgres SQL RPC used by the Player App so Admin and Player
      // rankings, tie-breakers, and prize allocations always match with zero row truncation.
      const { data: rpcData, error: rpcErr } = await supabase.rpc(
        "recalculate_session_leaderboard",
        { p_session_id: sessionId }
      );
      if (rpcErr) {
        return NextResponse.json({ error: rpcErr.message }, { status: 500 });
      }
      const updatedCount = Number(
        (rpcData as { totalPlayers?: number } | null)?.totalPlayers ?? 0
      );
      return NextResponse.json({ ok: true, updatedCount });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to update leaderboard" },
      { status: 500 }
    );
  }
}
