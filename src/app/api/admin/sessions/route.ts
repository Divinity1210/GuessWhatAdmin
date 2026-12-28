import { NextRequest, NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase";
import { fetchAllRows } from "@/lib/supabase-pagination";

export type PrizeTier = {
  rank_from: number;
  rank_to: number;
  amount: number;
};

export const PRESET_36_WINNERS: PrizeTier[] = [
  { rank_from: 1, rank_to: 1, amount: 100000 },
  { rank_from: 2, rank_to: 2, amount: 50000 },
  { rank_from: 3, rank_to: 3, amount: 20000 },
  { rank_from: 4, rank_to: 36, amount: 10000 },
];

export const PRESET_49_WINNERS: PrizeTier[] = [
  { rank_from: 1, rank_to: 1, amount: 100000 },
  { rank_from: 2, rank_to: 2, amount: 50000 },
  { rank_from: 3, rank_to: 3, amount: 20000 },
  { rank_from: 4, rank_to: 23, amount: 10000 },
  { rank_from: 24, rank_to: 49, amount: 5000 },
];

export async function GET() {
  try {
    const supabase = createServiceClient();
    const [
      { data: sessions, error: sErr },
      { data: questions, error: qErr },
      { data: sessionQuestions },
      entries,
      { data: appSettings },
    ] = await Promise.all([
      supabase
        .from("game_sessions")
        .select("*")
        .order("starts_at", { ascending: false }),
      supabase
        .from("questions")
        .select("id, title, category, type, status, question_options(id, label, position)")
        .order("created_at", { ascending: false }),
      supabase
        .from("session_questions")
        .select("session_id, question_id, position")
        .order("position", { ascending: true }),
      fetchAllRows((from, to) =>
        supabase
          .from("session_entries")
          .select("id, session_id, user_id, total_score, final_rank")
          .order("id", { ascending: true })
          .range(from, to)
      ),
      supabase.from("app_settings").select("key, value"),
    ]);

    if (sErr) return NextResponse.json({ error: sErr.message }, { status: 500 });
    if (qErr) return NextResponse.json({ error: qErr.message }, { status: 500 });

    const optionToQuestion = new Map<string, string>();
    const questionMap = new Map<
      string,
      { id: string; title: string; category: string; type: string; status: string; optionCount: number }
    >();
    for (const q of questions ?? []) {
      const opts = q.question_options ?? [];
      for (const opt of opts as { id: string }[]) {
        optionToQuestion.set(opt.id, q.id);
      }
      questionMap.set(q.id, {
        id: q.id,
        title: q.title,
        category: q.category || "General",
        type: q.type || "text",
        status: q.status || "published",
        optionCount: opts.length,
      });
    }

    // Fetch exact unlimited-scale play and guess totals per session directly from Postgres RPC
    const feedbackBySession = new Map<
      string,
      {
        totalPlays: number;
        uniquePlayers: number;
        totalGuesses: number;
        questionGuesses: Map<string, number>;
      }
    >();
    const rpcResults = await Promise.all(
      (sessions ?? []).map(async (s) => {
        const { data: fb } = await supabase.rpc("get_session_feedback_summary", {
          p_session_id: s.id,
        });
        return { sessionId: s.id, fb };
      })
    );
    for (const { sessionId, fb } of rpcResults) {
      const parsed = (fb ?? {}) as {
        totalPlays?: number;
        uniquePlayers?: number;
        totalGuesses?: number;
        optionStats?: { optionId: string; selectionCount: number }[];
      };
      const qCounts = new Map<string, number>();
      for (const stat of parsed.optionStats ?? []) {
        const qid = optionToQuestion.get(stat.optionId);
        if (qid) {
          qCounts.set(qid, (qCounts.get(qid) ?? 0) + Number(stat.selectionCount ?? 0));
        }
      }
      feedbackBySession.set(sessionId, {
        totalPlays: Number(parsed.totalPlays ?? 0),
        uniquePlayers: Number(parsed.uniquePlayers ?? 0),
        totalGuesses: Number(parsed.totalGuesses ?? 0),
        questionGuesses: qCounts,
      });
    }

    const pausedMap = new Map<string, boolean>();
    for (const row of appSettings ?? []) {
      if (row.key.startsWith("session_paused_")) {
        const sid = row.key.replace("session_paused_", "");
        const val = (row.value ?? {}) as { paused?: boolean };
        if (val.paused) pausedMap.set(sid, true);
      }
    }

    // Enrich sessions with exact participating players, guesses submitted, repeat plays, and assigned questions
    const enrichedSessions = (sessions ?? []).map((s) => {
      const sEntries = (entries ?? []).filter((e) => e.session_id === s.id);
      const fb = feedbackBySession.get(s.id);

      const sqList = (sessionQuestions ?? [])
        .filter((sq) => sq.session_id === s.id)
        .sort((a, b) => a.position - b.position)
        .map((sq) => {
          const qMeta = questionMap.get(sq.question_id);
          const qGuesses = fb?.questionGuesses.get(sq.question_id) ?? 0;
          return {
            position: sq.position,
            question_id: sq.question_id,
            title: qMeta?.title || "Question",
            category: qMeta?.category || "General",
            type: qMeta?.type || "text",
            option_count: qMeta?.optionCount ?? 10,
            guesses_count: qGuesses,
          };
        });

      const uniquePlayers = Math.max(
        fb?.uniquePlayers ?? 0,
        new Set(sEntries.map((e) => e.user_id)).size
      );
      const totalPlays = Math.max(fb?.totalPlays ?? 0, sEntries.length);

      return {
        ...s,
        is_paused: pausedMap.get(s.id) ?? false,
        participating_players: uniquePlayers,
        entries_count: sEntries.length,
        total_plays: totalPlays,
        repeat_plays: Math.max(0, totalPlays - sEntries.length),
        guesses_submitted: fb?.totalGuesses ?? 0,
        assigned_questions: sqList,
        session_questions: [{ count: sqList.length }],
        session_entries: [{ count: sEntries.length }],
      };
    });

    const publishedQuestions = (questions ?? [])
      .filter((q) => q.status === "published")
      .map((q) => ({
        id: q.id,
        title: q.title,
        category: q.category || "General",
        type: q.type || "text",
      }));

    return NextResponse.json({
      sessions: enrichedSessions,
      publishedQuestions,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to fetch sessions" },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const supabase = createServiceClient();
    const body = await req.json();
    const {
      name,
      startsAt,
      endsAt,
      entryFee = 0,
      prizePool = 500000,
      status = "active",
      selectedQuestionIds = [],
      prizePreset = "36_winners",
      prizeStructure,
    } = body;

    if (!name || !startsAt || !endsAt) {
      return NextResponse.json(
        { error: "Name, start time, and end time are required." },
        { status: 400 }
      );
    }
    if (!Array.isArray(selectedQuestionIds) || selectedQuestionIds.length < 1) {
      return NextResponse.json(
        { error: "Please select questions for this session (standard is 10 questions)." },
        { status: 400 }
      );
    }

    const poolNum = Number(prizePool);
    const chosenStructure: PrizeTier[] =
      Array.isArray(prizeStructure) && prizeStructure.length > 0
        ? prizeStructure
        : prizePreset === "49_winners"
        ? PRESET_49_WINNERS
        : PRESET_36_WINNERS;

    const { data: session, error: sError } = await supabase
      .from("game_sessions")
      .insert({
        name: name.trim(),
        status,
        starts_at: new Date(startsAt).toISOString(),
        ends_at: new Date(endsAt).toISOString(),
        entry_fee_coins: Number(entryFee),
        prize_pool: poolNum,
        prize_structure: chosenStructure,
      })
      .select()
      .single();

    if (sError || !session) {
      return NextResponse.json(
        { error: sError?.message || "Failed to create session" },
        { status: 500 }
      );
    }

    const sqRows = selectedQuestionIds.map((qid: string, idx: number) => ({
      session_id: session.id,
      question_id: qid,
      position: idx + 1,
    }));

    const { error: sqError } = await supabase.from("session_questions").insert(sqRows);
    if (sqError) {
      return NextResponse.json({ error: sqError.message }, { status: 500 });
    }

    return NextResponse.json({ ok: true, session });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to create session" },
      { status: 500 }
    );
  }
}

async function scoreAndPublishSession(sessionId: string) {
  const supabase = createServiceClient();

  // Compute and publish final rankings atomically using the same Postgres SQL RPC as the Player App
  const { error: rpcErr } = await supabase.rpc("recalculate_session_leaderboard", {
    p_session_id: sessionId,
  });
  if (rpcErr) {
    throw new Error(rpcErr.message);
  }

  const nowIso = new Date().toISOString();
  await Promise.all([
    supabase
      .from("session_entries")
      .update({ completed_at: nowIso })
      .eq("session_id", sessionId)
      .is("completed_at", null),
    supabase
      .from("game_sessions")
      .update({ status: "completed" })
      .eq("id", sessionId),
    supabase.from("app_settings").upsert({
      key: `session_paused_${sessionId}`,
      value: { paused: false },
      updated_at: nowIso,
    }),
  ]);
}

export async function PATCH(req: NextRequest) {
  try {
    const supabase = createServiceClient();
    const body = await req.json();
    const {
      id,
      action,
      status,
      name,
      startsAt,
      endsAt,
      entryFee,
      prizePool,
      prizePreset,
      prizeStructure,
      selectedQuestionIds,
    } = body;

    if (!id) {
      return NextResponse.json({ error: "Session ID is required" }, { status: 400 });
    }

    if (action === "close_and_score") {
      await scoreAndPublishSession(id);
      return NextResponse.json({ ok: true });
    }

    if (action === "pause") {
      await supabase.from("game_sessions").update({ status: "upcoming" }).eq("id", id);
      await supabase.from("app_settings").upsert({
        key: `session_paused_${id}`,
        value: { paused: true, paused_at: new Date().toISOString() },
        updated_at: new Date().toISOString(),
      });
      return NextResponse.json({ ok: true });
    }

    if (action === "resume" || action === "start") {
      await supabase.from("game_sessions").update({ status: "active" }).eq("id", id);
      await supabase.from("app_settings").upsert({
        key: `session_paused_${id}`,
        value: { paused: false, resumed_at: new Date().toISOString() },
        updated_at: new Date().toISOString(),
      });
      return NextResponse.json({ ok: true });
    }

    if (action === "edit_session") {
      const updates: Record<string, unknown> = {};
      if (name !== undefined) updates.name = name.trim();
      if (startsAt !== undefined) updates.starts_at = new Date(startsAt).toISOString();
      if (endsAt !== undefined) updates.ends_at = new Date(endsAt).toISOString();
      if (entryFee !== undefined) updates.entry_fee_coins = Number(entryFee);
      if (prizePool !== undefined) updates.prize_pool = Number(prizePool);
      if (status !== undefined) updates.status = status;

      if (Array.isArray(prizeStructure) && prizeStructure.length > 0) {
        updates.prize_structure = prizeStructure;
      } else if (prizePreset === "49_winners") {
        updates.prize_structure = PRESET_49_WINNERS;
      } else if (prizePreset === "36_winners") {
        updates.prize_structure = PRESET_36_WINNERS;
      }

      const { data: updatedSession, error: uErr } = await supabase
        .from("game_sessions")
        .update(updates)
        .eq("id", id)
        .select()
        .single();

      if (uErr) {
        return NextResponse.json({ error: uErr.message }, { status: 500 });
      }

      // Sync prize_awarded and leaderboards.prize atomically when prize_structure changes
      if (updates.prize_structure) {
        await supabase.rpc("recalculate_session_leaderboard", {
          p_session_id: id,
        });
      }

      if (Array.isArray(selectedQuestionIds) && selectedQuestionIds.length > 0) {
        await supabase.from("session_questions").delete().eq("session_id", id);
        const sqRows = selectedQuestionIds.map((qid: string, idx: number) => ({
          session_id: id,
          question_id: qid,
          position: idx + 1,
        }));
        await supabase.from("session_questions").insert(sqRows);
      }

      return NextResponse.json({ ok: true, session: updatedSession });
    }

    if (status) {
      const { data, error } = await supabase
        .from("game_sessions")
        .update({ status })
        .eq("id", id)
        .select()
        .single();
      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      return NextResponse.json({ ok: true, session: data });
    }

    return NextResponse.json({ error: "No valid action or status provided" }, { status: 400 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to update session" },
      { status: 500 }
    );
  }
}
