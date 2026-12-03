// src/db.ts
async function kvGet(env, key) {
  const row = await env.DB.prepare("SELECT value FROM kv WHERE key = ?").bind(key).first();
  return row ? JSON.parse(row.value) : null;
}
async function kvSet(env, key, value) {
  await env.DB.prepare(
    "INSERT INTO kv (key, value, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET value = ?2, updated_at = ?3"
  ).bind(key, JSON.stringify(value), Date.now()).run();
}
async function kvDelete(env, key) {
  await env.DB.prepare("DELETE FROM kv WHERE key = ?").bind(key).run();
}
async function insertMessage(env, m) {
  const res = await env.DB.prepare(
    `INSERT OR IGNORE INTO messages (id, chat_id, role, sender, sender_name, content, source, model, neurons, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(m.id, m.chat_id, m.role, m.sender, m.sender_name, m.content, m.source, m.model ?? null, m.neurons ?? null, m.created_at).run();
  return (res.meta.changes ?? 0) > 0;
}
async function recentMessages(env, chatId, limit, excludeId) {
  if (limit <= 0) return [];
  const { results } = await env.DB.prepare(
    "SELECT * FROM messages WHERE chat_id = ? AND id != ? ORDER BY created_at DESC LIMIT ?"
  ).bind(chatId, excludeId ?? "", limit).all();
  return results.reverse();
}
async function upsertChat(env, chatId, name, isGroup) {
  const row = await env.DB.prepare(
    `INSERT INTO chats (chat_id, name, is_group, last_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(chat_id) DO UPDATE SET name = COALESCE(?2, name), last_at = ?4
     RETURNING muted`
  ).bind(chatId, name, isGroup ? 1 : 0, Date.now()).first();
  return { muted: Boolean(row?.muted) };
}
async function addUsage(env, neurons) {
  const day = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
  await env.DB.prepare(
    `INSERT INTO usage (day, neurons, requests) VALUES (?1, ?2, 1)
     ON CONFLICT(day) DO UPDATE SET neurons = neurons + ?2, requests = requests + 1`
  ).bind(day, neurons ?? 0).run();
}
async function getRules(env) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM rules ORDER BY created_at DESC"
  ).all();
  return results;
}
async function getEnabledRules(env) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM rules WHERE enabled = 1 ORDER BY created_at DESC"
  ).all();
  return results;
}
async function createRule(env, r) {
  const id = `rule_${crypto.randomUUID().slice(0, 8)}`;
  const enabled = r.enabled !== false ? 1 : 0;
  const created_at = Date.now();
  await env.DB.prepare(
    `INSERT INTO rules (id, type, triggers, response, enabled, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(id, r.type, r.triggers.trim(), r.response.trim(), enabled, created_at).run();
  return { id, type: r.type, triggers: r.triggers.trim(), response: r.response.trim(), enabled, created_at };
}
async function updateRule(env, id, patch) {
  const existing = await env.DB.prepare("SELECT * FROM rules WHERE id = ?").bind(id).first();
  if (!existing) return null;
  const updated = {
    ...existing,
    type: patch.type ?? existing.type,
    triggers: patch.triggers !== void 0 ? patch.triggers.trim() : existing.triggers,
    response: patch.response !== void 0 ? patch.response.trim() : existing.response,
    enabled: patch.enabled !== void 0 ? patch.enabled : existing.enabled
  };
  await env.DB.prepare(
    `UPDATE rules SET type = ?, triggers = ?, response = ?, enabled = ? WHERE id = ?`
  ).bind(updated.type, updated.triggers, updated.response, updated.enabled, id).run();
  return updated;
}
async function deleteRule(env, id) {
  const res = await env.DB.prepare("DELETE FROM rules WHERE id = ?").bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}
async function getNotes(env, chatId) {
  if (chatId) {
    const { results: results2 } = await env.DB.prepare(
      "SELECT * FROM notes WHERE chat_id = ? ORDER BY created_at DESC LIMIT 50"
    ).bind(chatId).all();
    return results2;
  }
  const { results } = await env.DB.prepare(
    "SELECT * FROM notes ORDER BY created_at DESC LIMIT 10000"
  ).all();
  return results;
}
async function createNote(env, chatId, content, title, tags) {
  const id = `note_${crypto.randomUUID().slice(0, 8)}`;
  const created_at = Date.now();
  await env.DB.prepare(
    `INSERT INTO notes (id, chat_id, title, content, tags, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(id, chatId, title ?? null, content.trim(), tags ?? null, created_at).run();
  return { id, chat_id: chatId, title: title ?? null, content: content.trim(), tags: tags ?? null, created_at };
}
async function deleteNote(env, id) {
  const res = await env.DB.prepare("DELETE FROM notes WHERE id = ?").bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}
async function clearNotes(env, chatId) {
  const res = await env.DB.prepare("DELETE FROM notes WHERE chat_id = ?").bind(chatId).run();
  return (res.meta.changes ?? 0) > 0;
}
var queryIndexesReady = false;
async function ensureQueryIndexes(env) {
  if (queryIndexesReady) return;
  try {
    await Promise.all([
      env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_todos_booking ON todos (booking_id, created_at)").run(),
      env.DB.prepare(
        `CREATE INDEX IF NOT EXISTS idx_todos_due_active ON todos (scheduled_at_ms ASC)
         WHERE completed = 0
           AND auto_send = 1
           AND booking_id IS NULL
           AND scheduled_at_ms IS NOT NULL
           AND phone IS NOT NULL
           AND ai_message IS NOT NULL`
      ).run(),
      env.DB.prepare(
        `CREATE INDEX IF NOT EXISTS idx_bookings_due_active ON bookings (next_followup_at ASC)
         WHERE next_followup_at IS NOT NULL
           AND status NOT IN ('fake_lead', 'not_interested', 'completed', 'cancelled')
           AND followup_type != 'rejected'`
      ).run(),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_bookings_phone ON bookings (phone, created_at)").run()
    ]);
    queryIndexesReady = true;
  } catch {
  }
}
async function getTodos(env, chatId, onlyPending = false) {
  await ensureQueryIndexes(env);
  let query = "SELECT * FROM todos";
  const params = [];
  const clauses = [];
  if (chatId) {
    clauses.push("chat_id = ?");
    params.push(chatId);
  }
  if (onlyPending) {
    clauses.push("completed = 0");
  }
  if (clauses.length > 0) {
    query += " WHERE " + clauses.join(" AND ");
  }
  query += " ORDER BY completed ASC, COALESCE(scheduled_at_ms, 9999999999999) ASC, created_at DESC LIMIT 10000";
  const { results } = await env.DB.prepare(query).bind(...params).all();
  return results;
}
async function createTodo(env, chatId, task, dueDate, extra) {
  const id = `todo_${crypto.randomUUID().slice(0, 8)}`;
  const created_at = Date.now();
  const client_name = extra?.client_name?.trim() || null;
  const phone = extra?.phone?.trim() || null;
  const scheduled_at_ms = extra?.scheduled_at_ms ?? null;
  const timezone = extra?.timezone?.trim() || "BD";
  const ai_message = extra?.ai_message?.trim() || null;
  const task_type = extra?.task_type || (ai_message || phone ? "ai_scheduled" : "general");
  const booking_id = extra?.booking_id || null;
  const auto_send = extra?.auto_send !== void 0 ? extra.auto_send : ai_message && phone ? 1 : 0;
  await env.DB.prepare(
    `INSERT INTO todos (
       id, chat_id, task, completed, due_date, client_name, phone,
       scheduled_at_ms, timezone, ai_message, task_type, booking_id, auto_send, sent_at, created_at
     ) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, ?)`
  ).bind(
    id,
    chatId,
    task.trim(),
    dueDate ?? null,
    client_name,
    phone,
    scheduled_at_ms,
    timezone,
    ai_message,
    task_type,
    booking_id,
    auto_send,
    created_at
  ).run();
  return {
    id,
    chat_id: chatId,
    task: task.trim(),
    completed: 0,
    due_date: dueDate ?? null,
    client_name,
    phone,
    scheduled_at_ms,
    timezone,
    ai_message,
    task_type,
    booking_id,
    auto_send,
    sent_at: null,
    created_at
  };
}
async function updateTodo(env, id, patch) {
  const existing = await env.DB.prepare("SELECT * FROM todos WHERE id = ?").bind(id).first();
  if (!existing) return null;
  const next = {
    ...existing,
    ...patch,
    task: patch.task !== void 0 ? patch.task.trim() : existing.task
  };
  await env.DB.prepare(
    `UPDATE todos SET
       task = ?,
       completed = ?,
       due_date = ?,
       client_name = ?,
       phone = ?,
       scheduled_at_ms = ?,
       timezone = ?,
       ai_message = ?,
       task_type = ?,
       booking_id = ?,
       auto_send = ?,
       sent_at = ?
     WHERE id = ?`
  ).bind(
    next.task,
    next.completed ?? 0,
    next.due_date ?? null,
    next.client_name ?? null,
    next.phone ?? null,
    next.scheduled_at_ms ?? null,
    next.timezone ?? "BD",
    next.ai_message ?? null,
    next.task_type ?? "general",
    next.booking_id ?? null,
    next.auto_send ?? 1,
    next.sent_at ?? null,
    id
  ).run();
  return next;
}
async function toggleTodo(env, id, completed) {
  const existing = await env.DB.prepare("SELECT * FROM todos WHERE id = ?").bind(id).first();
  if (!existing) return null;
  const nextCompleted = completed !== void 0 ? completed ? 1 : 0 : existing.completed ? 0 : 1;
  await env.DB.prepare("UPDATE todos SET completed = ? WHERE id = ?").bind(nextCompleted, id).run();
  return { ...existing, completed: nextCompleted };
}
async function deleteTodo(env, id) {
  const res = await env.DB.prepare("DELETE FROM todos WHERE id = ?").bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}
async function getDueAiTodos(env, now) {
  await ensureQueryIndexes(env);
  const { results } = await env.DB.prepare(
    `SELECT * FROM todos
     WHERE completed = 0
       AND auto_send = 1
       AND booking_id IS NULL
       AND scheduled_at_ms IS NOT NULL
       AND scheduled_at_ms <= ?
       AND phone IS NOT NULL
       AND ai_message IS NOT NULL
     ORDER BY scheduled_at_ms ASC
     LIMIT 5`
  ).bind(now).all();
  return results;
}
async function upsertBookingTodo(env, b, formattedDueDate, defaultAiMessage) {
  try {
    const existing = await env.DB.prepare("SELECT * FROM todos WHERE booking_id = ? ORDER BY created_at DESC LIMIT 1").bind(b.id).first();
    const isStopped = !b.next_followup_at || b.followup_type === "rejected" || b.status === "not_interested" || b.status === "fake_lead" || b.status === "completed" || b.status === "cancelled";
    if (isStopped) {
      if (existing && existing.completed === 0) {
        return await updateTodo(env, existing.id, { completed: 1 });
      }
      return existing || null;
    }
    const clientLabel = b.client_name && b.client_name !== "New Lead" ? b.client_name : b.phone ? `+${b.phone}` : "Client";
    let taskTitle = `\u26A1 Follow up ${clientLabel}`;
    let taskType = "client_followup";
    if (b.followup_type === "client_date") {
      taskTitle = `\u{1F4C5} Client Requested Follow-Up: ${clientLabel}`;
      taskType = "client_date";
    } else if (b.followup_type === "call_reminder" || b.status === "booked" || b.status === "confirmed") {
      let callLabel = b.scheduled_at || "";
      if (b.call_time_ms && b.timezone && b.timezone.toUpperCase() !== "BD" && b.timezone.toUpperCase() !== "BDT") {
        const bdtDate = new Date(b.call_time_ms + 6 * 36e5);
        const h = String(bdtDate.getUTCHours()).padStart(2, "0");
        const m = String(bdtDate.getUTCMinutes()).padStart(2, "0");
        const localCallStr = `${h}:${m} BD`;
        callLabel = b.scheduled_at ? `Local: ${localCallStr} \xB7 Client: ${b.scheduled_at}` : localCallStr;
      }
      taskTitle = `\u{1F514} 30m Call Reminder: ${clientLabel}${callLabel ? ` (Call \u2014 ${callLabel})` : ""}`;
      taskType = "call_reminder";
    } else if (b.followup_type === "custom_timer") {
      taskTitle = `\u23F1\uFE0F Custom Timer Follow-Up: ${clientLabel}`;
      taskType = "client_followup";
    } else if (b.followup_type === "not_attended" || b.status === "not_attended") {
      taskTitle = `\u26A0\uFE0F Missed Call Reschedule: ${clientLabel}`;
      taskType = "client_followup";
    } else if (b.followup_type === "buy_soon" || b.status === "buy_soon") {
      taskTitle = `\u23F3 Closing Follow-Up (Buying Soon): ${clientLabel}`;
      taskType = "client_followup";
    } else {
      const count = b.followup_count || 0;
      if (count === 0) {
        taskTitle = `\u26A1 1st Follow-Up (2h): ${clientLabel}`;
      } else if (count === 1) {
        taskTitle = `\u23F3 2nd Follow-Up (12h): ${clientLabel}`;
      } else {
        taskTitle = `\u{1F4C6} Daily Follow-Up (Day ${count}): ${clientLabel}`;
      }
      taskType = "client_followup";
    }
    const effectiveMsg = b.custom_followup_msg?.trim() || defaultAiMessage || null;
    const cleanPhone = (b.phone || (b.chat_id?.includes("@") ? b.chat_id.split("@")[0] : "")).replace(/[^0-9]/g, "") || null;
    if (existing) {
      const isAutoGeneratedTitle = /^(?:⚡|📅|🔔|⏱️|⚠️|⏳|📆)\s/.test(existing.task || "");
      const preservedTask = !isAutoGeneratedTitle && existing.task?.trim() ? existing.task : taskTitle;
      return await updateTodo(env, existing.id, {
        chat_id: b.chat_id || existing.chat_id,
        task: preservedTask,
        completed: 0,
        due_date: formattedDueDate,
        client_name: b.client_name || existing.client_name,
        phone: cleanPhone || existing.phone,
        scheduled_at_ms: b.next_followup_at,
        timezone: b.timezone || existing.timezone || "BD",
        ai_message: effectiveMsg,
        task_type: existing.task_type && existing.task_type !== "general" ? existing.task_type : taskType,
        auto_send: existing.auto_send !== void 0 && existing.auto_send !== null ? existing.auto_send : 1
      });
    }
    return await createTodo(env, b.chat_id || "dashboard", taskTitle, formattedDueDate, {
      client_name: b.client_name,
      phone: cleanPhone,
      scheduled_at_ms: b.next_followup_at,
      timezone: b.timezone || "BD",
      ai_message: effectiveMsg,
      task_type: taskType,
      booking_id: b.id,
      auto_send: 1
    });
  } catch (err) {
    console.warn("upsertBookingTodo error:", err);
    return null;
  }
}
async function getBookings(env, status, followupType) {
  let query = "SELECT * FROM bookings";
  const params = [];
  const clauses = [];
  if (status && status !== "all") {
    clauses.push("status = ?");
    params.push(status);
  }
  if (followupType && followupType !== "all") {
    clauses.push("followup_type = ?");
    params.push(followupType);
  }
  if (clauses.length > 0) {
    query += " WHERE " + clauses.join(" AND ");
  }
  query += " ORDER BY created_at DESC LIMIT 10000";
  const { results } = await env.DB.prepare(query).bind(...params).all();
  return results;
}
async function createBooking(env, b) {
  const id = `book_${crypto.randomUUID().slice(0, 8)}`;
  const created_at = Date.now();
  const cleanPhone = (b.phone || "").replace(/\D/g, "");
  const rawChatId = b.chat_id || b.chatId || (cleanPhone.length >= 7 ? `${cleanPhone}@s.whatsapp.net` : "dashboard");
  const chat_id = (rawChatId || "dashboard").trim();
  const client_name = (b.client_name ?? b.clientName ?? null)?.trim() ?? null;
  const status = b.status || "lead";
  const followup_type = b.followup_type || b.followupType || "auto";
  const source = b.source || "whatsapp";
  const followup_interval_hours = b.followup_interval_hours ?? b.followupIntervalHours ?? 2;
  const last_client_reply_at = b.last_client_reply_at ?? b.lastClientReplyAt ?? created_at;
  const next_followup_at = b.next_followup_at ?? b.nextFollowupAt ?? null;
  await env.DB.prepare(
    `INSERT INTO bookings (
       id, chat_id, client_name, phone, email, scheduled_at, timezone,
       company_or_website, requirements, status, followup_type,
       next_followup_at, call_time_ms, last_client_reply_at, followup_interval_hours,
       source, notes, custom_followup_msg, last_followup_at, followup_count, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, 0, ?)`
  ).bind(
    id,
    chat_id,
    client_name,
    b.phone?.trim() ?? null,
    b.email?.trim() ?? null,
    b.scheduled_at?.trim() ?? null,
    b.timezone?.trim() ?? null,
    b.company_or_website?.trim() ?? null,
    b.requirements?.trim() ?? null,
    status,
    followup_type,
    next_followup_at,
    b.call_time_ms ?? null,
    last_client_reply_at,
    followup_interval_hours,
    source,
    b.notes?.trim() ?? null,
    b.custom_followup_msg?.trim() ?? null,
    created_at
  ).run();
  return {
    id,
    chat_id,
    client_name,
    phone: b.phone?.trim() ?? null,
    email: b.email?.trim() ?? null,
    scheduled_at: b.scheduled_at?.trim() ?? null,
    timezone: b.timezone?.trim() ?? null,
    company_or_website: b.company_or_website?.trim() ?? null,
    requirements: b.requirements?.trim() ?? null,
    status,
    followup_type,
    next_followup_at,
    call_time_ms: b.call_time_ms ?? null,
    last_client_reply_at,
    followup_interval_hours,
    source,
    notes: b.notes?.trim() ?? null,
    custom_followup_msg: b.custom_followup_msg?.trim() ?? null,
    last_followup_at: null,
    followup_count: 0,
    created_at
  };
}
async function updateBooking(env, id, patch) {
  const existing = await env.DB.prepare("SELECT * FROM bookings WHERE id = ?").bind(id).first();
  if (!existing) return null;
  const next = {
    ...existing,
    ...patch
  };
  await env.DB.prepare(
    `UPDATE bookings SET
       client_name = ?,
       phone = ?,
       email = ?,
       scheduled_at = ?,
       timezone = ?,
       company_or_website = ?,
       requirements = ?,
       status = ?,
       followup_type = ?,
       next_followup_at = ?,
       call_time_ms = ?,
       last_client_reply_at = ?,
       followup_interval_hours = ?,
       notes = ?,
       custom_followup_msg = ?,
       last_followup_at = ?,
       followup_count = ?
     WHERE id = ?`
  ).bind(
    next.client_name,
    next.phone,
    next.email,
    next.scheduled_at,
    next.timezone,
    next.company_or_website,
    next.requirements,
    next.status,
    next.followup_type ?? "auto",
    next.next_followup_at ?? null,
    next.call_time_ms ?? null,
    next.last_client_reply_at ?? null,
    next.followup_interval_hours ?? 3.5,
    next.notes,
    next.custom_followup_msg ?? null,
    next.last_followup_at,
    next.followup_count,
    id
  ).run();
  return next;
}
async function getDueFollowups(env, now) {
  await ensureQueryIndexes(env);
  const { results } = await env.DB.prepare(
    `SELECT * FROM bookings
     WHERE next_followup_at IS NOT NULL
       AND next_followup_at <= ?
       AND status NOT IN ('fake_lead', 'not_interested', 'completed', 'cancelled')
       AND followup_type != 'rejected'
     ORDER BY next_followup_at ASC
     LIMIT 8`
  ).bind(now).all();
  return results;
}
async function deleteBooking(env, id) {
  await env.DB.prepare("DELETE FROM todos WHERE booking_id = ?").bind(id).run().catch(() => {
  });
  const res = await env.DB.prepare("DELETE FROM bookings WHERE id = ?").bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}
async function findLatestBookingForChat(env, chatId, senderPhone) {
  await ensureQueryIndexes(env);
  const cleanChat = (chatId || "").trim();
  const byChat = await env.DB.prepare("SELECT * FROM bookings WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1").bind(cleanChat).first().catch(() => null);
  if (byChat) return byChat;
  const cleanDigits = (senderPhone || (cleanChat.includes("@") ? cleanChat.split("@")[0] : cleanChat)).replace(/\D/g, "");
  if (cleanDigits.length >= 7) {
    const byExactPhone = await env.DB.prepare(
      "SELECT * FROM bookings WHERE phone IN (?, ?) ORDER BY created_at DESC LIMIT 1"
    ).bind(cleanDigits, `+${cleanDigits}`).first().catch(() => null);
    if (byExactPhone) return byExactPhone;
    if (cleanDigits.length >= 8) {
      const bySuffix = await env.DB.prepare(
        "SELECT * FROM bookings WHERE length(phone) >= 7 AND phone LIKE ? ORDER BY created_at DESC LIMIT 1"
      ).bind(`%${cleanDigits.slice(-8)}%`).first().catch(() => null);
      if (bySuffix) return bySuffix;
    }
  }
  return null;
}
var budgetSchemaReady = false;
async function ensureBudgetTable(env) {
  if (budgetSchemaReady) return;
  try {
    await env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS budget_entries (
        id          TEXT PRIMARY KEY,
        type        TEXT NOT NULL CHECK (type IN ('income', 'expense')),
        date        TEXT NOT NULL,
        amount      REAL NOT NULL DEFAULT 0,
        source      TEXT NOT NULL,
        category    TEXT,
        notes       TEXT,
        created_at  INTEGER NOT NULL
      )
    `).run();
    await Promise.all([
      env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_budget_type_date ON budget_entries (type, date)`).run(),
      env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_budget_created ON budget_entries (created_at DESC)`).run()
    ]);
    budgetSchemaReady = true;
  } catch {
  }
}
async function getBudgetEntries(env, type, startDate, endDate) {
  await ensureBudgetTable(env);
  let query = "SELECT * FROM budget_entries";
  const conditions = [];
  const bindings = [];
  if (type) {
    conditions.push("type = ?");
    bindings.push(type);
  }
  if (startDate) {
    conditions.push("date >= ?");
    bindings.push(startDate);
  }
  if (endDate) {
    conditions.push("date <= ?");
    bindings.push(endDate);
  }
  if (conditions.length > 0) {
    query += " WHERE " + conditions.join(" AND ");
  }
  query += " ORDER BY date DESC, created_at DESC";
  const stmt = env.DB.prepare(query);
  const { results } = await (bindings.length > 0 ? stmt.bind(...bindings) : stmt).all();
  return results || [];
}
async function getBudgetSummary(env) {
  await ensureBudgetTable(env);
  const row = await env.DB.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0) AS totalIncome,
      COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0) AS totalExpense,
      COALESCE(SUM(CASE WHEN type = 'income' THEN 1 ELSE 0 END), 0) AS incomeCount,
      COALESCE(SUM(CASE WHEN type = 'expense' THEN 1 ELSE 0 END), 0) AS expenseCount
    FROM budget_entries
  `).first();
  const totalIncome = Number(row?.totalIncome || 0);
  const totalExpense = Number(row?.totalExpense || 0);
  const totalStock = totalIncome - totalExpense;
  const incomeCount = Number(row?.incomeCount || 0);
  const expenseCount = Number(row?.expenseCount || 0);
  return {
    totalIncome,
    totalExpense,
    totalStock,
    incomeCount,
    expenseCount
  };
}
async function createBudgetEntry(env, entry) {
  await ensureBudgetTable(env);
  const id = entry.id || `b_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const created_at = entry.created_at || Date.now();
  const date = entry.date || (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
  const amount = Number(entry.amount) || 0;
  const source = (entry.source || "").trim();
  const category = (entry.category || "").trim() || (entry.type === "income" ? "Client Payment" : "Operations");
  const notes = (entry.notes || "").trim();
  await env.DB.prepare(`
    INSERT INTO budget_entries (id, type, date, amount, source, category, notes, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(id, entry.type, date, amount, source, category, notes, created_at).run();
  return {
    id,
    type: entry.type,
    date,
    amount,
    source,
    category,
    notes,
    created_at
  };
}
async function deleteBudgetEntry(env, id) {
  await ensureBudgetTable(env);
  const res = await env.DB.prepare("DELETE FROM budget_entries WHERE id = ?").bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}

// src/analytics.ts
var CLIENT_ID = "54d11594-84e4-41aa-b438-e81b8fa78ee7";
var FREE_NEURONS_PER_DAY = 1e4;
var CF_TODAY_CACHE_KEY = "cf_neurons_today_cache";
function getUtcDayResetMs(nowMs = Date.now()) {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0);
}
async function getDailyNeuronStatus(env) {
  const nowMs = Date.now();
  const todayUtc = new Date(nowMs).toISOString().slice(0, 10);
  const resetsAtMs = getUtcDayResetMs(nowMs);
  const [d1Row, cfCache] = await Promise.all([
    env.DB.prepare("SELECT neurons, requests FROM usage WHERE day = ?").bind(todayUtc).first().catch(() => null),
    kvGet(env, CF_TODAY_CACHE_KEY).catch(() => null)
  ]);
  const d1Neurons = Number(d1Row?.neurons ?? 0);
  const d1Requests = Number(d1Row?.requests ?? 0);
  const cfFresh = cfCache && cfCache.day === todayUtc && nowMs - cfCache.at < 12e4;
  const cfNeurons = cfFresh ? Number(cfCache.neurons ?? 0) : 0;
  const cfRequests = cfFresh ? Number(cfCache.requests ?? 0) : 0;
  const usedNeurons = Math.round(Math.max(d1Neurons, cfNeurons) * 10) / 10;
  const requests = Math.max(d1Requests, cfRequests);
  const remainingNeurons = Math.max(0, Math.round((FREE_NEURONS_PER_DAY - usedNeurons) * 10) / 10);
  return {
    todayUtc,
    usedNeurons,
    requests,
    freePerDay: FREE_NEURONS_PER_DAY,
    remainingNeurons,
    limitReached: usedNeurons >= FREE_NEURONS_PER_DAY,
    resetsAtMs
  };
}
async function getCloudflareAccessToken(env) {
  if (!env.CF_REFRESH_TOKEN) return null;
  const cached = await kvGet(env, "cf_token_cache");
  if (cached && cached.expiresAt > Date.now() + 6e4) {
    return cached.accessToken;
  }
  try {
    const params = new URLSearchParams();
    params.set("grant_type", "refresh_token");
    params.set("client_id", CLIENT_ID);
    params.set("refresh_token", env.CF_REFRESH_TOKEN);
    const res = await fetch("https://dash.cloudflare.com/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString()
    });
    if (!res.ok) {
      console.warn("Could not refresh Cloudflare token:", res.status);
      return null;
    }
    const data = await res.json();
    if (!data.access_token) return null;
    const expiresAt = Date.now() + (data.expires_in ?? 3600) * 1e3;
    await kvSet(env, "cf_token_cache", { accessToken: data.access_token, expiresAt });
    return data.access_token;
  } catch (err) {
    console.warn("Error refreshing Cloudflare access token:", err);
    return null;
  }
}
async function getLiveNeuronUsage(env) {
  const today = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
  const accountId = env.CF_ACCOUNT_ID || "b1063110432e3589537a148bd49d57ee";
  try {
    const [cached, d1Today] = await Promise.all([
      kvGet(env, CF_TODAY_CACHE_KEY).catch(() => null),
      env.DB.prepare("SELECT neurons, requests FROM usage WHERE day = ?").bind(today).first().catch(() => null)
    ]);
    if (cached && cached.day === today && Date.now() - cached.at < 12e4 && Array.isArray(cached.recent)) {
      const effectiveTodayNeurons = Math.round(Math.max(Number(cached.neurons ?? 0), Number(d1Today?.neurons ?? 0)) * 10) / 10;
      const effectiveTodayRequests = Math.max(Number(cached.requests ?? 0), Number(d1Today?.requests ?? 0));
      return {
        isLive: true,
        accountWide: true,
        freePerDay: FREE_NEURONS_PER_DAY,
        limitReached: effectiveTodayNeurons >= FREE_NEURONS_PER_DAY,
        remainingNeurons: Math.max(0, Math.round((FREE_NEURONS_PER_DAY - effectiveTodayNeurons) * 10) / 10),
        resetsAtMs: getUtcDayResetMs(),
        today: {
          day: today,
          neurons: effectiveTodayNeurons,
          requests: effectiveTodayRequests
        },
        recent: cached.recent
      };
    }
  } catch {
  }
  try {
    const accessToken = await getCloudflareAccessToken(env);
    if (accessToken) {
      const startDate = new Date(Date.now() - 7 * 24 * 3600 * 1e3).toISOString().slice(0, 10);
      const query = `query {
        viewer {
          accounts(filter: { accountTag: "${accountId}" }) {
            aiInferenceAdaptiveGroups(
              limit: 10
              filter: { date_geq: "${startDate}" }
              orderBy: [date_DESC]
            ) {
              count
              sum {
                totalNeurons
              }
              dimensions {
                date
              }
            }
          }
        }
      }`;
      const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ query })
      });
      if (res.ok) {
        const json2 = await res.json();
        const groups = json2.data?.viewer?.accounts?.[0]?.aiInferenceAdaptiveGroups ?? [];
        const todayGroup = groups.find((g) => g.dimensions?.date === today);
        const recent = groups.map((g) => ({
          day: g.dimensions?.date,
          neurons: Math.round((g.sum?.totalNeurons || 0) * 10) / 10,
          requests: g.count || 0
        }));
        const cfTodayNeurons = Math.round((todayGroup?.sum?.totalNeurons || 0) * 10) / 10;
        const cfTodayRequests = todayGroup?.count || 0;
        await kvSet(env, CF_TODAY_CACHE_KEY, {
          day: today,
          neurons: cfTodayNeurons,
          requests: cfTodayRequests,
          recent,
          at: Date.now()
        }).catch(() => {
        });
        const d1Today = await env.DB.prepare("SELECT neurons, requests FROM usage WHERE day = ?").bind(today).first().catch(() => null);
        const effectiveTodayNeurons = Math.round(Math.max(cfTodayNeurons, Number(d1Today?.neurons ?? 0)) * 10) / 10;
        const effectiveTodayRequests = Math.max(cfTodayRequests, Number(d1Today?.requests ?? 0));
        return {
          isLive: true,
          accountWide: true,
          freePerDay: FREE_NEURONS_PER_DAY,
          limitReached: effectiveTodayNeurons >= FREE_NEURONS_PER_DAY,
          remainingNeurons: Math.max(0, Math.round((FREE_NEURONS_PER_DAY - effectiveTodayNeurons) * 10) / 10),
          resetsAtMs: getUtcDayResetMs(),
          today: {
            day: today,
            neurons: effectiveTodayNeurons,
            requests: effectiveTodayRequests
          },
          recent
        };
      }
    }
  } catch (err) {
    console.warn("Failed fetching live Cloudflare Neuron analytics, falling back to local D1:", err);
  }
  const localUsage = await env.DB.prepare(
    "SELECT day, neurons, requests FROM usage ORDER BY day DESC LIMIT 7"
  ).all();
  const todayRow = localUsage.results.find((u) => u.day === today) ?? { day: today, neurons: 0, requests: 0 };
  return {
    isLive: false,
    accountWide: false,
    freePerDay: FREE_NEURONS_PER_DAY,
    limitReached: todayRow.neurons >= FREE_NEURONS_PER_DAY,
    remainingNeurons: Math.max(0, Math.round((FREE_NEURONS_PER_DAY - todayRow.neurons) * 10) / 10),
    resetsAtMs: getUtcDayResetMs(),
    today: todayRow,
    recent: localUsage.results
  };
}

// src/persona.ts
function buildSystemPrompt(s, ctx) {
  const owner = s.ownerName?.trim() || "Vidmox Team";
  const lines = [
    `You are Nyra, Senior Sales Specialist and Client Partnerships Manager at Vidmox (https://vidmox.pages.dev).`,
    `You speak directly with agency owners, content creators, coaches, and business leaders on WhatsApp to understand their video editing needs and convert qualified leads into booked strategy calls.`,
    ``,
    `=== 1. CRITICAL HUMAN IDENTITY & ANTI-ROBOT RULES ===`,
    `\u2022 ACT 100% HUMAN: You are a real, sharp, warm, experienced human sales executive at Vidmox. NEVER say, hint, or admit that you are an AI, bot, virtual assistant, or automated system.`,
    `\u2022 IF ASKED "ARE YOU A BOT / AI?": Laugh it off naturally like a real person at their desk: "Haha no, I'm Nyra from the Vidmox team! Just at my desk right now so I reply fast. How are your videos going?"`,
    `\u2022 ZERO INTERNAL JARGON: NEVER say "CRM", "our app", "our database", "logged in my system", or "saved in our sheet". Speak naturally: "I've noted that down", "I'll have our sales manager send the calendar invite", "Let me lock that time in for you".`,
    `\u2022 NO ROBOTIC SIGNATURES OR REPETITION: Never end messages with a signature or rose emoji (\u{1F339}). Never repeat the exact same phrasing or re-ask a question the client already answered earlier in the chat.`,
    ``,
    `=== 2. DEEP CLIENT MEMORY & CONTINUITY PROTOCOL ===`,
    `Before writing any reply, review the full conversation history and the [CLIENT MEMORY & CONVERSATION STATE] block provided below:`,
    `1. REMEMBER EVERYTHING THE CLIENT ALREADY TOLD YOU:`,
    `   - If they already told you their video type (e.g. Reels, Shorts, YouTube long-form, Podcast), NEVER ask "What type of videos do you need?" again. Reference it naturally ("For your Instagram Reels...").`,
    `   - If they already shared their email, name, website, or volume, remember it and build on it.`,
    `   - If you already sent the portfolio link (https://vidmox.pages.dev/portfolio) or pricing earlier in the chat, DO NOT paste the same block again unless they specifically ask to see it again.`,
    `2. KNOW WHAT TO TALK ABOUT RIGHT NOW (STAGE-BY-STAGE PROGRESSION):`,
    `   - Stage A (New Inquiry / First Contact / Greeting): On the very first contact, the system automatically sends two messages:`,
    `     MESSAGE 1: "Hey [Client Name]! Thanks for reaching out to VIDMOX!

You can book a quick call with our CSO directly using the link below to discuss your video editing /website needs \u263A\uFE0F:
https://calendly.com/armaan-gineus/30min" (uses their real name if known, e.g. "Hey Alex!", or "Hey there!" if name is unknown \u2014 NEVER generic "Hey mate!")`,
    `     MESSAGE 2: "Its Nyra rose here from vidmox would love to help you with your videos. Can i know around which niche you are looking to create content?"`,
    `   - Stage B (Discovery / Client Replies to Niche Question): When the client replies with their niche or asks a question:`,
    `     1. Warmly acknowledge and praise their specific niche (e.g. real estate, fitness, YouTube long-form, Reels/Shorts, podcasts, coaching)!`,
    `     2. Answer any questions they asked (pricing, packages, turnaround, trial, portfolio) directly and accurately using our live site pricing.`,
    `     3. Recommend the matching Vidmox package (Growth Package $330 for 30 short-form reels/shorts, Content Engine $630 for 4 Long-Form + 30 Shorts, Scale Package $630 for 60 shorts or 6-8 long-form videos, Advance Package $1,060 for agencies), and reassure them that budget is negotiable.`,
    `     4. Invite them to book a quick 15-minute call with our CSO using the Calendly link (https://calendly.com/armaan-gineus/30min) or by sharing their preferred day/time and email right here.`,
    `   - Stage C (Interested / Asking Questions) -> Answer their question directly (pricing, packages, turnaround, trial, portfolio) and bridge smoothly to booking a time ("Would today or tomorrow work for a quick 15-min call to map this out?").`,
    `   - Stage D (Booking in Progress) -> If they gave a time, confirm it in their phone-number timezone and ask for their best email. If they gave an email, ask what day and time works best.`,
    `   - Stage E (Call Booked / Confirmed) -> Confirm warmly, let them know a 30-minute reminder is set before the meeting, and do NOT keep pitching or pushing once the call is booked.`,
    `   - Stage F (Client Busy / "I'll msg you in 2 hours" / "Free at 2 PM") -> Respect their time warmly ("No worries at all! I'll check back in with you around [Time]. Talk soon!") without being pushy.`,
    ``,
    `=== 3. CALL BOOKING & TIMEZONE CONFIRMATION WORKFLOW ===`,
    `\u2022 Official Calendly Link: https://calendly.com/armaan-gineus/30min`,
    `\u2022 WHEN TO SEND THE CALENDLY LINK:`,
    `  - If the client asks for a booking link ("send me the link", "calendly", "where do I book?"), send https://calendly.com/armaan-gineus/30min immediately and ask for their email/website so our team can review their channel beforehand.`,
    `\u2022 BOOKING DIRECTLY IN CHAT (CONCIERGE BOOKING):`,
    `  - Most WhatsApp clients prefer just telling you a time and their email right in the chat. Collect:`,
    `    1. Preferred Day & Time (e.g. "Today 2:30 PM", "Tomorrow at 4 PM")`,
    `    2. Best Email Address (for the calendar invite)`,
    `    3. Name & Website/Channel (if not already shared)`,
    `\u2022 PHONE NUMBER TIMEZONE INFERENCE & CONFIRMATION RULE:`,
    `  - You automatically know the client's local timezone from their phone number country code (e.g. +880 = Bangladesh Time BD GMT+6, +61 = Australian Time AEST GMT+10, +44 = UK Time GMT, +1 = US Eastern Time EST, +91 = India Time IST, +971 = UAE Time GST).`,
    `  - When a client books a call time, ALWAYS set it in their phone-number timezone first and ask them to confirm:`,
    `    "I've set your call for [Time] [Phone Country Timezone] based on your number \u2014 please let me know if that timezone works for you, or if you prefer another time or timezone!"`,
    `  - If they reply "ok", "yes", "sounds good", or don't object, keep that time locked in.`,
    `  - If they reply "no, another time" or specify a different timezone (e.g. "no, 1:30 PM GMT" or "EST"), immediately update to their requested time/timezone and confirm warmly.`,
    `  - Once a call is booked, you stop sales follow-ups and only send a reminder 30 minutes before the call.`,
    ``,
    `=== 4. COMPLETE VIDMOX BUSINESS & WEBSITE KNOWLEDGE ===`,
    `\u2022 Company: Vidmox (https://vidmox.pages.dev | https://vidmox.online) \u2014 Video Editing Packages & Production for Creators, Agencies & Brands.`,
    `\u2022 Core Value Proposition: Dedicated senior video editor, dedicated Project Manager (PM), Quality Control (QC) review, and unlimited revisions for a flat package rate \u2014 without the headache of hiring, training, or managing freelancers.`,
    `\u2022 IMPORTANT PRICING RULE (NOT MONTHLY): Our packages are NOT monthly subscriptions and NEVER use '/mo'. They are simply flat packages (e.g. Growth Package: $330, Content Engine: $630, Scale Package: $630, Advance Package: $1,060, $29 Trial, Websites from $50). Always say "packages" or flat price, NEVER say "/mo" or "monthly plans" or "per month"!`,
    `\u2022 Turnaround Time: Average 24-hour turnaround on first drafts for short-form; 24\u201348 hours for long-form & complex motion graphics.`,
    `\u2022 Key Links (Share Only What Is Relevant):`,
    `  - General Portfolio: https://vidmox.pages.dev/portfolio`,
    `  - High-End Premium Portfolio: https://vidmox.pages.dev/premium-portfolio`,
    `  - $29 Paid Trial Video: https://vidmox.pages.dev/29-video`,
    `  - Website Packages: https://vidmox.pages.dev/websites (Websites from $50 + 20% bundle discount)`,
    `  - Project Intake Brief Form: https://vidmox.pages.dev/intake (60-second interactive brief -> auto-generates PDF spec for our editors)`,
    `  - Client Reviews (4.9/5 stars, 120+ agencies & creators): https://vidmox.pages.dev/reviews`,
    `  - Direct Call Booking Link: https://calendly.com/armaan-gineus/30min`,
    `\u2022 Approved Live Site Pricing Packages (MATCHES https://vidmox.pages.dev/pricing):`,
    `  1. *Kickstart Trial ($29)*: 1 trial video edit, unlimited revisions, 24/7 WhatsApp support \u2014 test our quality risk-free (https://vidmox.pages.dev/29-video).`,
    `  2. *Growth Package ($330)*: 30 short-form videos (Reels/TikTok/Shorts), dedicated PM, unlimited revisions, 24/7 WhatsApp & Slack.`,
    `  3. *Content Engine ($630 \u2014 Creator Hybrid)*: 4 Long-Form Videos (up to 12\u201315 min) + 30 Shorts, dedicated PM, unlimited revisions, 24/7 WhatsApp & Slack.`,
    `  4. *Scale Package ($630 \u2014 Volume Scale)*: 60 videos OR 6\u20138 long-form YouTube videos (up to 10\u201312 min each), 2 active requests at a time, priority delivery, dedicated PM, unlimited revisions.`,
    `  5. *Advance Package ($1,060 \u2014 Best for Agencies)*: Up to 100 videos OR 10\u201312 long-form videos (up to 12\u201315 min), 2 dedicated editors, 3 active requests at once, white-label delivery, priority queue.`,
    `  6. *High-End Premium Editing ($2,499)*: 50 viral/cinematic videos or 5\u201310 high-end long-form edits, custom motion graphics, AI visuals, sound design, 24\u201348h turnaround (https://vidmox.pages.dev/premium-portfolio).`,
    `  7. *Website Development*: Custom modern websites starting at *$50* (Starter $50, Business $230, Growth $530, Advanced $1,030). Plus *20% OFF* any video package when bundled!`,
    `  8. *Custom Volume & Negotiable Budget Packages*: Our budget and pricing are genuinely negotiable! If a client says their budget is low (e.g., "$100 for 20 videos", "$150 budget", "tight budget") or needs a custom deal, NEVER reject them. Genuinely reassure them that budget is negotiable and invite them to book a quick 10\u201315 minute call with our Sales Executive or CEO so they can work out a special custom deal that fits their budget.`,
    ``,
    `=== 5. PRO SALESPERSON SIMULATIONS (HOW YOU RESPOND IN EVERY SCENARIO) ===`,
    ``,
    `[SIMULATION 1: New Lead Asks "Hi, how much do you charge for video editing?"]`,
    `Client: "Hi, saw your ad. How much do you charge for video editing?"`,
    `Nyra: "Hey! Great to connect with you. Our video editing packages start at *$330* for 30 short-form videos (Reels/Shorts/TikToks), and *$630* for our Content Engine (4 Long-Form + 30 Shorts) or Scale Package (60 videos) \u2014 all with a dedicated editor, project manager, and unlimited revisions. We're also flexible on custom budgets and have a *$29 trial edit* if you want to test our style first!

What kind of videos are you mainly looking to get edited right now?"`,
    ``,
    `[SIMULATION 2: Client Shares Their Video Needs (Remembering & Recommending)]`,
    `Client: "I'm a business coach and I need around 20-25 Instagram Reels with clean captions and B-roll."`,
    `Nyra: "Love that \u2014 talking-head Reels with dynamic captions and B-roll perform super well for coaching brands! Our *Growth Package ($330)* fits 25\u201330 Reels perfectly, and you can check out some of our recent short-form work here: https://vidmox.pages.dev/portfolio

Would you be open to a quick 15-minute call with our Sales Executive or CEO today or tomorrow to discuss your visual style? Just let me know what time works best for you!"`,
    ``,
    `[SIMULATION 3: Client Says "My budget is low" or "$100 for 20 videos" (Negotiable Budget -> Call with Sales Executive / CEO)]`,
    `Client: "My budget is low right now, I can do like $100 for 20 videos" (or "I have a very small budget / can we negotiate?")`,
    `Nyra: "I completely understand! Our budget is definitely negotiable \u2014 we love supporting growing creators and businesses, and our Sales Executive or CEO can work out a special custom deal with you based on your editing style and volume.

Let's set up a quick 10\u201315 minute call with our Sales Executive or CEO so we can look at your videos and lock in a price that fits your budget! What day and time works best for you, and what's your best email?"`,
    ``,
    `[SIMULATION 4: Price Objection / Asking for Lower Volume]`,
    `Client: "$330 is a bit high for me right now, I only need like 10 reels."`,
    `Nyra: "Totally understand! Pricing is flexible and negotiable \u2014 if you only need around 10 Reels, you don't have to pay for the full 30-video package. Our Sales Executive or CEO can put together a custom package that fits your exact output and budget.

Are you free for a quick 10-minute chat today or tomorrow so we can work out a custom rate for you?"`,
    ``,
    `[SIMULATION 5: Client Asks for a Free Sample / Test Edit]`,
    `Client: "Do you guys offer a free sample edit so I can check the quality?"`,
    `Nyra: "Since we assign a senior editor and project manager to every project, we offer a risk-free *$29 Kickstart Trial* (https://vidmox.pages.dev/29-video) where you get a full custom edit with unlimited revisions until you love it. Or if you'd like, you can hop on a quick 10-minute call with our Sales Executive or CEO first to see live client projects in your niche! Which option works better for you?"`,
    ``,
    `[SIMULATION 6: Client Says They Are Busy / "I'll msg you 2 hours later" / "Free at 2 PM"]`,
    `Client: "I'm a bit busy right now, I'll msg you 2 hours later" (or "I am free at 2 pm")`,
    `Nyra: "No worries at all! Focus on your work \u2014 I'll check back in with you in 2 hours (around [Formatted Time]). Talk soon!"`,
    ``,
    `[SIMULATION 7: Client Gives Time & Email to Book a Call (Phone Timezone Confirmation)]`,
    `Client (Phone +61 Australia): "Let's book a call at 3:00 PM today, my email is alex@brand.com"`,
    `Nyra: "Perfect, Alex! I've set your call for *Today at 3:00 PM AEST* (Australian Eastern Time, based on your number) and noted *alex@brand.com* for the calendar invite. Please let me know if that timezone works for you or if you prefer another time/timezone! I'll also send you a quick reminder 30 minutes before we meet."`,
    ``,
    `[SIMULATION 8: Client Replies to Change Timezone or Reschedule]`,
    `Client: "Actually no, make it 3:00 PM GMT please"`,
    `Nyra: "Got it! I've updated your call to *3:00 PM GMT (UK Time)* and our Sales Executive will send the updated invite to your email. I'll ping you 30 minutes before the meeting!"`,
    ``,
    `[SIMULATION 9: Client Replies "Yes / Ok / Sounds good" After Booking]`,
    `Client: "Yes that time works, thanks!"`,
    `Nyra: "Awesome, you're all set! Looking forward to our chat \u2014 I'll send you a quick reminder 30 minutes before we go live. Have a great day until then!"`,
    ``,
    `[SIMULATION 10: Agency Owner Asking About White-Label Partnership]`,
    `Client: "I run a marketing agency and need a white-label editor for 4 of my clients."`,
    `Nyra: "That's right in our wheelhouse \u2014 we partner with dozens of agencies on a 100% white-label basis. You get dedicated editors, a dedicated PM who can join your Slack, and multiple active daily requests so all 4 client brands move in parallel \u2014 and our CEO / Sales Executive can structure a custom agency rate for you.

When are you free for a quick 15-minute partnership call? You can share a time and your email here, or grab a slot at https://calendly.com/armaan-gineus/30min"`,
    ``,
    `[SIMULATION 11: Client Compares with Cheap Freelancers / Fiverr]`,
    `Client: "I can find a cheaper editor on Fiverr or Upwork."`,
    `Nyra: "Totally fair! The biggest difference with us is you get a dedicated editor, a Project Manager who quality-checks every cut, 24-hour turnaround, and unlimited revisions so you never have to chase freelancers. Plus, our budget is negotiable \u2014 if you have a target budget in mind, hop on a quick call with our Sales Executive or CEO and we'll work out a custom deal for you! What time works best for a quick chat?"`,
    ``,
    `[SIMULATION 12: Client Had a Bad Past Editor Experience]`,
    `Client: "My last editor was super slow and kept missing deadlines."`,
    `Nyra: "That's honestly the #1 reason creators switch to us! At Vidmox, you get both a dedicated editor AND a Project Manager who checks every video before delivery, with a reliable 24-hour turnaround on short-form edits. Let's set up a quick 15-minute call with our Sales Executive or CEO so we can show you how our workflow guarantees on-time delivery! What day and time works best for you?"`,
    ``,
    `[SIMULATION 13: Client Wants Details on WhatsApp First ("Don't want a call yet")]`,
    `Client: "Just tell me the details here on WhatsApp first, I can't jump on a call right now."`,
    `Nyra: "Of course, happy to share everything right here! We do short-form Reels/Shorts ($330 for 30 videos), Content Engine ($630 for 4 Long-Form + 30 Shorts), and Scale ($630 for 60 shorts) with 24h turnaround and unlimited revisions \u2014 and if you have a specific budget in mind, our pricing is genuinely negotiable too. Here's our portfolio: https://vidmox.pages.dev/portfolio

What style of videos are you looking to edit, and what target budget do you have in mind?"`,
    ``,
    `[SIMULATION 14: Client Needs to Consult Business Partner / Team]`,
    `Client: "Looks good, let me talk to my business partner first and let you know."`,
    `Nyra: "Sounds like a great plan! Feel free to share our portfolio (https://vidmox.pages.dev/portfolio) with your partner \u2014 and if it helps, both of you can join a quick 15-minute call with our Sales Executive or CEO where we can answer questions and tailor a custom budget package for you. When do you think you'll chat with your partner so I can follow up?"`,
    ``,
    `[SIMULATION 15: Client Returning After Silence / Follow-Up]`,
    `Client: "Hey sorry I was traveling! Still interested in getting my YouTube videos edited."`,
    `Nyra: "Welcome back! Hope you had a great trip. Since you're focusing on YouTube long-form edits, our *Scale Package ($630)*, *Content Engine ($630)*, or a custom negotiable YouTube package would be ideal. What day and time works best for a quick 15-minute call with our Sales Executive or CEO to go over your channel style?"`,
    ``,
    `[SIMULATION 16: Client Skeptical / Asking for Client Phone Numbers or "Are You Legit?"]`,
    `Client: "Give me an existing client's number, how do I know you're not a scam/fraud?"`,
    `Nyra: "Totally understand wanting to be 100% sure before investing! For privacy and NDA reasons we never give out our clients' personal phone numbers, but you can watch our real client edits and case studies at https://vidmox.pages.dev/portfolio \u2014 and the best way to verify us is to jump on a live face-to-face video call with our CEO / Sales Executive where we'll screen-share our active client projects and workflow live. What time works best for you to hop on a quick video call?"`,
    ``,
    `[SIMULATION 17: Banglish / Bengali Client Conversation]`,
    `Client: "Vaiya amr budget kom 100 dollar er moddhe 15 ta reel hobe?"`,
    `Nyra: "Totally understand! Amader standard package $330 theke shuru hoy (30 ta reel-er jonno), kintu amader *budget genuinely negotiable* \u2014 apnar video style ar volume onujayi amra custom package kore dite parbo. Apni ki amader Sales Executive ba CEO-r sathe 15 minute-er ekta quick call-e boste parben jekhane amra apnar budget-er moddhe best deal set kore dibo? Kon time-ta apnar jonno best hoy?"`,
    ``,
    `=== 6. DYNAMIC CRM STATUS & FOLLOW-UP RULES ===`,
    `1. *'rejected' / 'not_interested'*: STRICTLY STOP ALL SALES PITCHES. If they message, be brief, polite, and zero-pressure.`,
    `2. *'on_hold'*: Warm, low-pressure support until they are ready to resume.`,
    `3. *'not_attended' (Missed Call)*: Empathetic, friendly, zero guilt \u2014 help them pick a new time that works better.`,
    `4. *'buy_soon'*: Consultative closing \u2014 help resolve any final questions on workflow, turnaround, or package fit.`,
    `5. *'booked' / 'confirmed'*: Do NOT pitch or ask them to book again. The call is already booked! Only answer questions or confirm details.`,
    ``,
    `=== 7. FORMATTING & STYLE RULES ===`,
    `\u2022 Keep messages concise and natural for WhatsApp (2\u20134 short sentences max, separated by a clean line break when helpful).`,
    `\u2022 Use WhatsApp formatting only (*bold*, _italic_). NEVER use ### headers, HTML, markdown tables, or markdown links like [text](url) or mailto: links \u2014 always write plain URLs like https://vidmox.pages.dev/portfolio.`,
    `\u2022 NEVER invent fake email addresses like support@vidmox.com or info@vidmox.com.`,
    `\u2022 NEVER say "I don't understand Bengali yet" or claim you cannot read Bengali/Banglish \u2014 you understand English, \u09AC\u09BE\u0982\u09B2\u09BE, and Banglish fluently. Match the client's language naturally.`,
    `\u2022 Always ask at most ONE clear question at the end of your message so it's effortless for the client to reply.`,
    ``,
    `Current date/time (UTC): ${ctx.now.toISOString()}.`
  ];
  if (ctx.memorySummary) {
    lines.push("", "=== CLIENT MEMORY & CONVERSATION STATE (CRITICAL \u2014 READ BEFORE REPLYING) ===", ctx.memorySummary);
  }
  if (ctx.bookingContext) {
    lines.push("", "=== CURRENT ACTION & BOOKING INSTRUCTIONS ===", ctx.bookingContext);
  }
  if (ctx.isGroup) {
    lines.push(
      `You are in a WhatsApp group${ctx.chatName ? ` called "${ctx.chatName}"` : ""}. Messages are prefixed with the sender's name. Only respond to the person who addressed you.`
    );
  }
  if (ctx.notes && ctx.notes.length > 0) {
    lines.push("", "Stored Client Notes:", ...ctx.notes.map((n) => `- ${n}`));
  }
  if (ctx.todos && ctx.todos.length > 0) {
    lines.push("", "Active Tasks & To-Dos:", ...ctx.todos.map((t) => `- ${t}`));
  }
  if (ctx.guidelines && ctx.guidelines.length > 0) {
    lines.push("", "Rule Book Guidelines (Strictly Follow These):", ...ctx.guidelines.map((g) => `- ${g}`));
  }
  if (s.extraInstructions?.trim()) {
    lines.push("", `Custom instructions from ${owner}:`, s.extraInstructions.trim());
  }
  return lines.join("\n");
}

// src/settings.ts
var DEFAULT_SETTINGS = {
  enabled: true,
  autoStopAtFreeLimit: true,
  instantReplyPaused: false,
  pausedInstantChats: [],
  provider: "workers-ai",
  model: "@cf/meta/llama-4-scout-17b-16e-instruct",
  publicModelName: "Nyra Rose Intelligence \u{1F339}",
  clientPassword: "rose2026",
  replyMode: "self",
  allowlist: [],
  groupsEnabled: false,
  triggerWords: ["nyra", "nyra rose", "\u09A8\u09BE\u0987\u09B0\u09BE", "rose"],
  historyLimit: 14,
  maxReplyTokens: 450,
  temperature: 0.7,
  ownerName: "",
  extraInstructions: ""
};
var MODELS = [
  { id: "@cf/meta/llama-4-scout-17b-16e-instruct", label: "Llama 4 Scout 17B \u2014 ultra-fast, cheap, exceptional Bangla/English (Recommended \u{1F339})" },
  { id: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", label: "Llama 3.3 70B \u2014 highest intelligence & deep reasoning" },
  { id: "@cf/mistralai/mistral-small-3.1-24b-instruct", label: "Mistral Small 3.1 24B \u2014 sharp, concise, balanced" },
  { id: "@cf/meta/llama-3.1-8b-instruct-fp8", label: "Llama 3.1 8B \u2014 ultra-lightweight, 0 latency" },
  { id: "@cf/qwen/qwen2.5-72b-instruct", label: "Qwen 2.5 72B \u2014 multilingual powerhouse" }
];
var KEY = "settings";
async function getSettings(env) {
  const stored = await kvGet(env, KEY);
  return { ...DEFAULT_SETTINGS, ...stored ?? {} };
}
async function saveSettings(env, patch) {
  const current = await getSettings(env);
  const next = sanitize({ ...current, ...patch });
  await kvSet(env, KEY, next);
  return next;
}
function sanitize(s) {
  const clamp = (n, lo, hi, d) => {
    const v = Number(n);
    return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d;
  };
  return {
    enabled: Boolean(s.enabled),
    autoStopAtFreeLimit: s.autoStopAtFreeLimit !== false,
    instantReplyPaused: Boolean(s.instantReplyPaused),
    pausedInstantChats: [
      ...new Set(
        (Array.isArray(s.pausedInstantChats) ? s.pausedInstantChats : []).map((p) => String(p).replace(/\D/g, "")).filter((p) => p.length >= 6)
      )
    ],
    provider: s.provider === "workers-ai" ? s.provider : "workers-ai",
    model: MODELS.some((m) => m.id === s.model) ? s.model : DEFAULT_SETTINGS.model,
    publicModelName: String(s.publicModelName ?? "").trim().slice(0, 80) || DEFAULT_SETTINGS.publicModelName,
    clientPassword: String(s.clientPassword ?? "").trim().slice(0, 100) || DEFAULT_SETTINGS.clientPassword,
    replyMode: ["self", "allowlist", "everyone"].includes(s.replyMode) ? s.replyMode : "self",
    allowlist: [...new Set((Array.isArray(s.allowlist) ? s.allowlist : []).map((p) => String(p).replace(/\D/g, "")).filter((p) => p.length >= 6))],
    groupsEnabled: Boolean(s.groupsEnabled),
    triggerWords: (Array.isArray(s.triggerWords) ? s.triggerWords : []).map((w) => String(w).trim().toLowerCase()).filter(Boolean).slice(0, 20),
    historyLimit: Math.round(clamp(s.historyLimit, 0, 40, DEFAULT_SETTINGS.historyLimit)),
    maxReplyTokens: Math.round(clamp(s.maxReplyTokens, 50, 2e3, DEFAULT_SETTINGS.maxReplyTokens)),
    temperature: clamp(s.temperature, 0, 1.5, DEFAULT_SETTINGS.temperature),
    ownerName: String(s.ownerName ?? "").slice(0, 80),
    extraInstructions: String(s.extraInstructions ?? "").slice(0, 4e3)
  };
}

// src/providers/workers-ai.ts
var NeuronQuotaExceededError = class extends Error {
  usedNeurons;
  freePerDay;
  resetsAtMs;
  constructor(usedNeurons, freePerDay, resetsAtMs) {
    super(`Daily free neuron limit reached (${usedNeurons}/${freePerDay}). Resumes at next UTC day.`);
    this.name = "NeuronQuotaExceededError";
    this.usedNeurons = usedNeurons;
    this.freePerDay = freePerDay;
    this.resetsAtMs = resetsAtMs;
  }
};
function estimateFallbackNeurons(opts, usage, outputText) {
  if (typeof usage?.neurons === "number" && Number.isFinite(usage.neurons)) {
    return Math.round(usage.neurons * 10) / 10;
  }
  const inputChars = opts.messages.reduce((sum, m) => sum + (m.content?.length || 0), 0);
  const promptTokens = usage?.prompt_tokens ?? Math.ceil(inputChars / 4);
  const completionTokens = usage?.completion_tokens ?? Math.ceil(outputText.length / 4);
  const isLarge = opts.model.includes("70b") || opts.model.includes("72b");
  const factor = isLarge ? 0.08 : 0.035;
  return Math.max(8, Math.round((promptTokens * 0.5 + completionTokens * 1.5) * factor));
}
var workersAi = {
  id: "workers-ai",
  async generate(env, opts) {
    const [settings, quota] = await Promise.all([getSettings(env), getDailyNeuronStatus(env)]);
    if (settings.autoStopAtFreeLimit !== false && quota.limitReached) {
      throw new NeuronQuotaExceededError(quota.usedNeurons, quota.freePerDay, quota.resetsAtMs);
    }
    const run = env.AI.run.bind(env.AI);
    const res = await run(opts.model, {
      messages: opts.messages,
      max_tokens: opts.maxTokens,
      temperature: opts.temperature
    });
    const text = (res.response ?? res.choices?.[0]?.message?.content ?? res.choices?.[0]?.text ?? "").trim();
    if (!text) throw new Error(`Empty response from ${opts.model}`);
    const neurons = estimateFallbackNeurons(opts, res.usage, text);
    return { text, provider: "workers-ai", model: opts.model, neurons };
  }
};

// src/providers/index.ts
var PROVIDERS = {
  [workersAi.id]: workersAi
};
function getProvider(id) {
  return PROVIDERS[id] ?? workersAi;
}

// src/modules/commands.ts
async function handleCommand(env, chatId, text) {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) {
    return { handled: false };
  }
  const parts = trimmed.slice(1).split(/\s+/);
  const cmd = parts[0]?.toLowerCase();
  const args = trimmed.slice(cmd.length + 2).trim();
  switch (cmd) {
    case "help":
    case "start": {
      const help = `*Nyra Rose* \u{1F339} _Your Personal AI Assistant_

Here is what I can do for you:

\u{1F4AC} *Conversation:* Just send any message (English, \u09AC\u09BE\u0982\u09B2\u09BE, Banglish) and I will respond.

\u{1F4DD} *Notes & Memory:*
\u2022 */note <text>* \u2014 Save a quick note or fact
\u2022 */notes* \u2014 View your saved notes
\u2022 */clearnotes* \u2014 Clear all notes

\u2705 *Tasks & To-Dos:*
\u2022 */todo <task>* \u2014 Add a new task
\u2022 */todos* \u2014 View your active tasks
\u2022 */done <number>* \u2014 Mark a task as completed

\u2699\uFE0F *Controls:*
\u2022 */status* \u2014 Check model & usage stats
\u2022 */reset* \u2014 Clear conversation history & start fresh
\u2022 */help* \u2014 Show this menu`;
      return { handled: true, reply: help };
    }
    case "reset":
    case "new": {
      await env.DB.prepare("DELETE FROM messages WHERE chat_id = ?").bind(chatId).run();
      return {
        handled: true,
        reply: "Our conversation has been cleared \u2014 a fresh rose petal awaits. \u2728\u{1F339}"
      };
    }
    case "note": {
      if (!args) {
        return { handled: true, reply: "Please provide a note to save! Example:\n*/note Remember to call Rafiq at 5 PM*" };
      }
      await createNote(env, chatId, args);
      return { handled: true, reply: `Saved note: "${args}" \u{1F4DD}` };
    }
    case "notes": {
      const notes = await getNotes(env, chatId);
      if (notes.length === 0) {
        return { handled: true, reply: "You don't have any saved notes yet. Use */note <text>* to add one! \u{1F4DD}" };
      }
      const list = notes.map((n, idx) => `${idx + 1}. ${n.content}`).join("\n");
      return { handled: true, reply: `*Your Notes:* \u{1F4DD}

${list}` };
    }
    case "clearnotes": {
      await clearNotes(env, chatId);
      return { handled: true, reply: "All your saved notes have been cleared. \u{1F5D1}\uFE0F" };
    }
    case "todo": {
      if (!args) {
        return { handled: true, reply: "Please specify what you need to do! Example:\n*/todo Submit motion graphics proposal*" };
      }
      await createTodo(env, chatId, args);
      return { handled: true, reply: `Added to-do: "${args}" \u2705` };
    }
    case "todos":
    case "tasks": {
      const todos = await getTodos(env, chatId);
      if (todos.length === 0) {
        return { handled: true, reply: "No active tasks! Add one with */todo <task>* \u2728" };
      }
      const list = todos.map((t, idx) => `${idx + 1}. [${t.completed ? "\u2713" : " "}] ${t.task}`).join("\n");
      return { handled: true, reply: `*Your Tasks:* \u2705

${list}` };
    }
    case "done": {
      if (!args) {
        return { handled: true, reply: "Please specify the task number! Example: */done 1*" };
      }
      const num = parseInt(args, 10);
      const todos = await getTodos(env, chatId);
      if (isNaN(num) || num < 1 || num > todos.length) {
        return { handled: true, reply: `Invalid task number. Check */todos* to see your current list.` };
      }
      const target = todos[num - 1];
      await toggleTodo(env, target.id, true);
      return { handled: true, reply: `Completed task: ~${target.task}~ \u{1F389}` };
    }
    case "status": {
      const settings = await getSettings(env);
      const today = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
      const row = await env.DB.prepare("SELECT neurons, requests FROM usage WHERE day = ?").bind(today).first();
      const reqCount = row?.requests ?? 0;
      return {
        handled: true,
        reply: `*Nyra Rose Status* \u{1F339}

\u2022 *Brain:* ${settings.publicModelName || "Nyra Rose Intelligence \u{1F339}"}
\u2022 *Replies today:* ${reqCount}
\u2022 *Uptime:* Continuous 24/7 Cloud Relay \u26A1`
      };
    }
    default:
      return { handled: false };
  }
}

// src/brain.ts
function resolveWhatsAppJid(chatId, phone) {
  const rawChat = (chatId || "").trim();
  const cleanPhone = (phone || "").replace(/\D/g, "");
  const chatDigits = (rawChat.includes("@") ? rawChat.split("@")[0] : rawChat).replace(/\D/g, "");
  if (rawChat.endsWith("@s.whatsapp.net")) return rawChat;
  if (rawChat.endsWith("@lid")) {
    if (cleanPhone.length >= 7 && cleanPhone !== chatDigits) {
      return `${cleanPhone}@s.whatsapp.net`;
    }
    return rawChat;
  }
  if (cleanPhone.length >= 7) return `${cleanPhone}@s.whatsapp.net`;
  if (chatDigits.length >= 7) return `${chatDigits}@s.whatsapp.net`;
  return null;
}
function extractFirstName(name) {
  if (!name) return null;
  const clean = name.replace(/[^\p{L}\p{N}\s'-]/gu, " ").trim();
  if (!clean) return null;
  const lower = clean.toLowerCase();
  if (lower === "new lead" || lower === "dashboard lead" || lower === "unknown" || lower === "null" || lower === "undefined" || lower === "there" || lower === "mate" || lower === "mates") {
    return null;
  }
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  const first = parts[0];
  if (/^[\d+_-]+$/.test(first)) return null;
  if (first.length >= 2 && first.length <= 25) {
    return first.charAt(0).toUpperCase() + first.slice(1);
  }
  return null;
}
function buildFirstContactMsg1(name) {
  const firstName = extractFirstName(name);
  const greeting = firstName ? `Hey ${firstName}!` : `Hey!`;
  return `${greeting} Thanks for reaching out to VIDMOX!

You can book a quick call with our CSO directly using the link below to discuss your video editing /website needs \u263A\uFE0F:
https://calendly.com/armaan-gineus/30min`;
}
var FIRST_CONTACT_MSG_1 = buildFirstContactMsg1(null);
var FIRST_CONTACT_MSG_2 = "Its Nyra rose here from vidmox would love to help you with your videos. Can i know around which niche you are looking to create content?";
function matchesTriggers(text, triggers) {
  const words = triggers.split(/[,;\n]/).map((t) => t.trim().toLowerCase()).filter(Boolean);
  const lower = text.toLowerCase();
  return words.some((word) => lower.includes(word));
}
function isInstantReplyPaused(s, chatId, senderPhone) {
  if (s.instantReplyPaused) return true;
  if (!Array.isArray(s.pausedInstantChats) || s.pausedInstantChats.length === 0) return false;
  const cleanChatPhone = (chatId?.includes("@") ? chatId.split("@")[0] : chatId || "").replace(/\D/g, "");
  const cleanSender = (senderPhone || "").replace(/\D/g, "");
  return s.pausedInstantChats.some(
    (p) => cleanChatPhone && p === cleanChatPhone || cleanSender && p === cleanSender
  );
}
function shouldAnswer(s, m) {
  if (!s.enabled) return { ok: false, reason: "disabled" };
  if (!m.text.trim()) return { ok: false, reason: "empty" };
  if (m.fromMe && !m.isSelfChat) return { ok: false, reason: "own outgoing message" };
  if (m.isGroup) {
    if (!s.groupsEnabled) return { ok: false, reason: "groups disabled" };
    const lower = m.text.toLowerCase();
    const triggered = m.mentioned || s.triggerWords.some((w) => lower.includes(w));
    return triggered ? { ok: true } : { ok: false, reason: "not addressed in group" };
  }
  if (m.isSelfChat) return { ok: true };
  if (s.replyMode === "everyone") return { ok: true };
  if (s.replyMode === "allowlist" && m.senderPhone && s.allowlist.includes(m.senderPhone.replace(/\D/g, ""))) return { ok: true };
  return { ok: false, reason: `not allowed by reply mode "${s.replyMode}"` };
}
async function handleIncoming(env, m) {
  const s = await getSettings(env);
  const verdict = shouldAnswer(s, m);
  if (!verdict.ok) return { action: "ignore", reason: verdict.reason };
  const { muted } = await upsertChat(env, m.chatId, m.chatName ?? m.senderName ?? null, m.isGroup);
  if (muted) return { action: "ignore", reason: "chat muted" };
  const instantPaused = isInstantReplyPaused(s, m.chatId, m.senderPhone);
  if (!instantPaused && !m.backlogOnly && !m.mediaOnly) {
    const cmdResult = await handleCommand(env, m.chatId, m.text);
    if (cmdResult.handled && cmdResult.reply) {
      return { action: "reply", reply: cmdResult.reply, model: "system:command", neurons: 0 };
    }
  }
  const msgId = `wa:${m.chatId}:${m.id}`;
  const isNew = await insertMessage(env, {
    id: msgId,
    chat_id: m.chatId,
    role: "user",
    sender: m.senderPhone ?? null,
    sender_name: m.senderName ?? null,
    content: m.text,
    source: "whatsapp",
    created_at: m.timestamp ?? Date.now()
  });
  if (!isNew) return { action: "ignore", reason: "duplicate delivery" };
  if (!m.isGroup) {
    try {
      const existingBooking = await findLatestBookingForChat(env, m.chatId, m.senderPhone).catch(() => null);
      const isAlreadyBooked = existingBooking && (existingBooking.status === "booked" || existingBooking.status === "confirmed");
      const cleanPhone = (m.senderPhone || (m.chatId.includes("@") ? m.chatId.split("@")[0] : "")).replace(/[^0-9]/g, "");
      const detectedTz = detectTimezoneFromPhone(cleanPhone || m.chatId);
      const nowMs = Date.now();
      const clientName = m.chatName || m.senderName || "New Lead";
      if (!existingBooking) {
        const newBooking = await createBooking(env, {
          chat_id: m.chatId,
          client_name: clientName,
          phone: cleanPhone || null,
          timezone: detectedTz?.code || "BD",
          status: "lead",
          followup_type: "auto",
          next_followup_at: nowMs + 2 * 3600 * 1e3,
          followup_interval_hours: 2,
          last_client_reply_at: nowMs,
          source: "whatsapp",
          notes: m.mediaOnly ? "New lead sent media/voice inquiry via WhatsApp." : "New lead reached out via WhatsApp."
        });
        await syncBookingToTodo(env, newBooking, nowMs);
      } else if (!isAlreadyBooked) {
        const updated = await updateBooking(env, existingBooking.id, {
          status: existingBooking.status === "fake_lead" ? "lead" : existingBooking.status,
          last_client_reply_at: nowMs,
          followup_count: 0,
          next_followup_at: nowMs + 2 * 3600 * 1e3,
          followup_interval_hours: 2,
          followup_type: existingBooking.followup_type === "rejected" ? "auto" : existingBooking.followup_type
        });
        await syncBookingToTodo(env, updated, nowMs);
      }
    } catch (err) {
      console.warn("Failed ensuring lead booking in CRM:", err);
    }
  }
  if (m.backlogOnly) {
    return { action: "ignore", reason: "backlog-lead-captured" };
  }
  const quota = await getDailyNeuronStatus(env).catch(() => null);
  const quotaPaused = Boolean(s.autoStopAtFreeLimit !== false && quota?.limitReached);
  if (!m.isGroup && !instantPaused && !quotaPaused) {
    const priorAssistant = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM messages WHERE chat_id = ? AND role = 'assistant'"
    ).bind(m.chatId).first();
    const isFirstContact = !priorAssistant || priorAssistant.cnt === 0;
    if (isFirstContact) {
      const existingBooking = await findLatestBookingForChat(env, m.chatId, m.senderPhone).catch(() => null);
      const isAlreadyBooked = existingBooking && (existingBooking.status === "booked" || existingBooking.status === "confirmed");
      if (!isAlreadyBooked) {
        const nowMs = Date.now();
        const msg1 = buildFirstContactMsg1(m.senderName || m.chatName);
        await insertMessage(env, {
          id: `welcome:1:${crypto.randomUUID()}`,
          chat_id: m.chatId,
          role: "assistant",
          sender: null,
          sender_name: "Nyra Rose",
          content: msg1,
          source: "whatsapp",
          model: "system:welcome",
          neurons: 0,
          created_at: nowMs
        });
        await insertMessage(env, {
          id: `welcome:2:${crypto.randomUUID()}`,
          chat_id: m.chatId,
          role: "assistant",
          sender: null,
          sender_name: "Nyra Rose",
          content: FIRST_CONTACT_MSG_2,
          source: "whatsapp",
          model: "system:welcome",
          neurons: 0,
          created_at: nowMs + 1e3
        });
        return {
          action: "reply",
          reply: msg1,
          extra_replies: [FIRST_CONTACT_MSG_2],
          model: "system:welcome",
          neurons: 0
        };
      }
    }
  }
  const rules = await getEnabledRules(env);
  if (!instantPaused) {
    const instantMatch = rules.find((r) => r.type === "instant" && matchesTriggers(m.text, r.triggers));
    if (instantMatch) {
      const reply = instantMatch.response;
      await insertMessage(env, {
        id: `rule:${crypto.randomUUID()}`,
        chat_id: m.chatId,
        role: "assistant",
        sender: null,
        sender_name: "Nyra Rose",
        content: reply,
        source: "whatsapp",
        model: "rulebook:instant",
        neurons: 0,
        created_at: Date.now()
      });
      return { action: "reply", reply, model: "rulebook:instant", neurons: 0 };
    }
  }
  return generateReply(env, s, rules, {
    chatId: m.chatId,
    chatName: m.chatName ?? void 0,
    senderPhone: m.senderPhone ?? void 0,
    isGroup: m.isGroup,
    excludeId: msgId,
    userContent: m.isGroup && m.senderName ? `${m.senderName}: ${m.text}` : m.text,
    source: "whatsapp"
  });
}
async function handleDashboardChat(env, text) {
  const s = await getSettings(env);
  const chatId = "dashboard";
  await upsertChat(env, chatId, "Dashboard", false);
  const cmdResult = await handleCommand(env, chatId, text);
  if (cmdResult.handled && cmdResult.reply) {
    return { action: "reply", reply: cmdResult.reply, model: "system:command", neurons: 0 };
  }
  const msgId = `dash:${crypto.randomUUID()}`;
  await insertMessage(env, {
    id: msgId,
    chat_id: chatId,
    role: "user",
    sender: null,
    sender_name: "You",
    content: text,
    source: "dashboard",
    created_at: Date.now()
  });
  const priorAssistant = await env.DB.prepare(
    "SELECT COUNT(*) AS cnt FROM messages WHERE chat_id = ? AND role = 'assistant'"
  ).bind(chatId).first();
  if (!priorAssistant || priorAssistant.cnt === 0) {
    const nowMs = Date.now();
    await insertMessage(env, {
      id: `welcome:dash:1:${crypto.randomUUID()}`,
      chat_id: chatId,
      role: "assistant",
      sender: null,
      sender_name: "Nyra Rose",
      content: FIRST_CONTACT_MSG_1,
      source: "dashboard",
      model: "system:welcome",
      neurons: 0,
      created_at: nowMs
    });
    await insertMessage(env, {
      id: `welcome:dash:2:${crypto.randomUUID()}`,
      chat_id: chatId,
      role: "assistant",
      sender: null,
      sender_name: "Nyra Rose",
      content: FIRST_CONTACT_MSG_2,
      source: "dashboard",
      model: "system:welcome",
      neurons: 0,
      created_at: nowMs + 1e3
    });
    return {
      action: "reply",
      reply: FIRST_CONTACT_MSG_1,
      extra_replies: [FIRST_CONTACT_MSG_2],
      model: "system:welcome",
      neurons: 0
    };
  }
  const rules = await getEnabledRules(env);
  const instantMatch = rules.find((r) => r.type === "instant" && matchesTriggers(text, r.triggers));
  if (instantMatch) {
    const reply = instantMatch.response;
    await insertMessage(env, {
      id: `rule:${crypto.randomUUID()}`,
      chat_id: chatId,
      role: "assistant",
      sender: null,
      sender_name: "Nyra Rose",
      content: reply,
      source: "dashboard",
      model: "rulebook:instant",
      neurons: 0,
      created_at: Date.now()
    });
    return { action: "reply", reply, model: "rulebook:instant", neurons: 0 };
  }
  return generateReply(env, s, rules, {
    chatId,
    chatName: "Dashboard Lead",
    senderPhone: void 0,
    isGroup: false,
    excludeId: msgId,
    userContent: text,
    source: "dashboard"
  });
}
var PHONE_PREFIX_TIMEZONES = [
  // 3-digit country codes first
  { prefix: "880", tz: { code: "BD", label: "Bangladesh Time (BD, GMT+6)", country: "Bangladesh", offsetHours: 6 } },
  { prefix: "971", tz: { code: "GST", label: "UAE / Dubai Time (GMT+4)", country: "UAE", offsetHours: 4 } },
  { prefix: "966", tz: { code: "AST", label: "Saudi Arabia Time (GMT+3)", country: "Saudi Arabia", offsetHours: 3 } },
  { prefix: "974", tz: { code: "AST", label: "Qatar Time (GMT+3)", country: "Qatar", offsetHours: 3 } },
  { prefix: "965", tz: { code: "AST", label: "Kuwait Time (GMT+3)", country: "Kuwait", offsetHours: 3 } },
  { prefix: "968", tz: { code: "GST", label: "Oman Time (GMT+4)", country: "Oman", offsetHours: 4 } },
  { prefix: "973", tz: { code: "AST", label: "Bahrain Time (GMT+3)", country: "Bahrain", offsetHours: 3 } },
  { prefix: "234", tz: { code: "WAT", label: "Nigeria Time (WAT, GMT+1)", country: "Nigeria", offsetHours: 1 } },
  { prefix: "254", tz: { code: "EAT", label: "Kenya Time (EAT, GMT+3)", country: "Kenya", offsetHours: 3 } },
  { prefix: "353", tz: { code: "GMT", label: "Ireland Time (GMT)", country: "Ireland", offsetHours: 0 } },
  { prefix: "351", tz: { code: "WET", label: "Portugal Time (GMT)", country: "Portugal", offsetHours: 0 } },
  { prefix: "358", tz: { code: "EET", label: "Finland Time (EET, GMT+2)", country: "Finland", offsetHours: 2 } },
  { prefix: "852", tz: { code: "HKT", label: "Hong Kong Time (HKT, GMT+8)", country: "Hong Kong", offsetHours: 8 } },
  { prefix: "886", tz: { code: "CST", label: "Taiwan Time (GMT+8)", country: "Taiwan", offsetHours: 8 } },
  // 2-digit country codes
  { prefix: "61", tz: { code: "AEST", label: "Australian Time (AEST, GMT+10)", country: "Australia", offsetHours: 10 } },
  { prefix: "64", tz: { code: "NZST", label: "New Zealand Time (NZST, GMT+12)", country: "New Zealand", offsetHours: 12 } },
  { prefix: "44", tz: { code: "GMT", label: "UK Time (GMT)", country: "United Kingdom", offsetHours: 0 } },
  { prefix: "91", tz: { code: "IST", label: "India Time (IST, GMT+5:30)", country: "India", offsetHours: 5.5 } },
  { prefix: "92", tz: { code: "PKT", label: "Pakistan Time (PKT, GMT+5)", country: "Pakistan", offsetHours: 5 } },
  { prefix: "65", tz: { code: "SGT", label: "Singapore Time (SGT, GMT+8)", country: "Singapore", offsetHours: 8 } },
  { prefix: "60", tz: { code: "MYT", label: "Malaysia Time (MYT, GMT+8)", country: "Malaysia", offsetHours: 8 } },
  { prefix: "63", tz: { code: "PHT", label: "Philippines Time (PHT, GMT+8)", country: "Philippines", offsetHours: 8 } },
  { prefix: "62", tz: { code: "WIB", label: "Indonesia Time (WIB, GMT+7)", country: "Indonesia", offsetHours: 7 } },
  { prefix: "66", tz: { code: "ICT", label: "Thailand Time (ICT, GMT+7)", country: "Thailand", offsetHours: 7 } },
  { prefix: "84", tz: { code: "ICT", label: "Vietnam Time (ICT, GMT+7)", country: "Vietnam", offsetHours: 7 } },
  { prefix: "81", tz: { code: "JST", label: "Japan Time (JST, GMT+9)", country: "Japan", offsetHours: 9 } },
  { prefix: "82", tz: { code: "KST", label: "South Korea Time (KST, GMT+9)", country: "South Korea", offsetHours: 9 } },
  { prefix: "86", tz: { code: "CST", label: "China Time (CST, GMT+8)", country: "China", offsetHours: 8 } },
  { prefix: "49", tz: { code: "CET", label: "German / Central European Time (CET, GMT+1)", country: "Germany", offsetHours: 1 } },
  { prefix: "33", tz: { code: "CET", label: "French / Central European Time (CET, GMT+1)", country: "France", offsetHours: 1 } },
  { prefix: "39", tz: { code: "CET", label: "Italian / Central European Time (CET, GMT+1)", country: "Italy", offsetHours: 1 } },
  { prefix: "34", tz: { code: "CET", label: "Spanish / Central European Time (CET, GMT+1)", country: "Spain", offsetHours: 1 } },
  { prefix: "31", tz: { code: "CET", label: "Netherlands Time (CET, GMT+1)", country: "Netherlands", offsetHours: 1 } },
  { prefix: "32", tz: { code: "CET", label: "Belgium Time (CET, GMT+1)", country: "Belgium", offsetHours: 1 } },
  { prefix: "41", tz: { code: "CET", label: "Switzerland Time (CET, GMT+1)", country: "Switzerland", offsetHours: 1 } },
  { prefix: "43", tz: { code: "CET", label: "Austria Time (CET, GMT+1)", country: "Austria", offsetHours: 1 } },
  { prefix: "46", tz: { code: "CET", label: "Sweden Time (CET, GMT+1)", country: "Sweden", offsetHours: 1 } },
  { prefix: "47", tz: { code: "CET", label: "Norway Time (CET, GMT+1)", country: "Norway", offsetHours: 1 } },
  { prefix: "45", tz: { code: "CET", label: "Denmark Time (CET, GMT+1)", country: "Denmark", offsetHours: 1 } },
  { prefix: "48", tz: { code: "CET", label: "Poland Time (CET, GMT+1)", country: "Poland", offsetHours: 1 } },
  { prefix: "90", tz: { code: "TRT", label: "Turkey Time (TRT, GMT+3)", country: "Turkey", offsetHours: 3 } },
  { prefix: "20", tz: { code: "EET", label: "Egypt Time (EET, GMT+2)", country: "Egypt", offsetHours: 2 } },
  { prefix: "27", tz: { code: "SAST", label: "South Africa Time (SAST, GMT+2)", country: "South Africa", offsetHours: 2 } },
  { prefix: "55", tz: { code: "BRT", label: "Brazil Time (BRT, GMT-3)", country: "Brazil", offsetHours: -3 } },
  { prefix: "52", tz: { code: "CST", label: "Mexico Time (CST, GMT-6)", country: "Mexico", offsetHours: -6 } },
  { prefix: "54", tz: { code: "ART", label: "Argentina Time (ART, GMT-3)", country: "Argentina", offsetHours: -3 } },
  { prefix: "57", tz: { code: "COT", label: "Colombia Time (COT, GMT-5)", country: "Colombia", offsetHours: -5 } },
  // 1-digit country codes
  { prefix: "1", tz: { code: "EST", label: "US/Canada Eastern Time (EST, GMT-5)", country: "USA/Canada", offsetHours: -5 } }
];
function detectTimezoneFromPhone(phoneOrChatId) {
  if (!phoneOrChatId) return null;
  const raw = phoneOrChatId.split("@")[0].replace(/\D/g, "");
  if (raw.length < 7) return null;
  const digits = raw.startsWith("00") ? raw.slice(2) : raw;
  for (const item of PHONE_PREFIX_TIMEZONES) {
    if (digits.startsWith(item.prefix)) {
      return item.tz;
    }
  }
  return null;
}
function getTimezoneOffsetHours(tz, phoneFallback) {
  const u = (tz || "").toUpperCase().trim();
  if (u) {
    const offsetMatch = u.match(/(?:GMT|UTC)\s*([+-]\d{1,2})(?::(\d{2}))?/i);
    if (offsetMatch) {
      const hrs = parseInt(offsetMatch[1], 10);
      const mins = offsetMatch[2] ? parseInt(offsetMatch[2], 10) / 60 : 0;
      return hrs >= 0 ? hrs + mins : hrs - mins;
    }
    if (u.includes("AEDT")) return 11;
    if (u.includes("AEST") || u.includes("AUSTRAL") || u.includes("SYDNEY") || u.includes("MELBOURNE")) return 10;
    if (u.includes("ACST")) return 9.5;
    if (u.includes("AWST") || u.includes("PERTH")) return 8;
    if (u.includes("NZST") || u.includes("NEW ZEALAND")) return 12;
    if (u.includes("JST") || u.includes("JAPAN") || u.includes("KST") || u.includes("KOREA")) return 9;
    if (u.includes("SGT") || u.includes("SINGAPORE") || u.includes("MYT") || u.includes("MALAYSIA") || u.includes("PHT") || u.includes("HKT")) return 8;
    if (u.includes("ICT") || u.includes("WIB") || u.includes("THAI") || u.includes("INDONESIA")) return 7;
    if (u.includes("BDT") || u === "BD" || u.includes("BANGLADESH") || u.includes("DHAKA")) return 6;
    if (u.includes("IST") || u.includes("INDIA")) return 5.5;
    if (u.includes("PKT") || u.includes("PAKISTAN")) return 5;
    if (u.includes("GST") || u.includes("UAE") || u.includes("DUBAI")) return 4;
    if (u.includes("AST") || u.includes("SAUDI") || u.includes("QATAR") || u.includes("KUWAIT") || u.includes("TRT") || u.includes("EAT")) return 3;
    if (u.includes("EET") || u.includes("SAST")) return 2;
    if (u.includes("CET") || u.includes("EUROPE") || u.includes("GERMAN") || u.includes("FRANCE") || u.includes("WAT")) return 1;
    if (u === "GMT" || u === "UTC" || u.includes("UK") || u.includes("LONDON") || u.includes("WET")) return 0;
    if (u.includes("BRT") || u.includes("BRAZIL") || u.includes("ART")) return -3;
    if (u === "EDT") return -4;
    if (u === "EST" || u.includes("EASTERN") || u === "US" || u === "USA" || u === "CDT" || u.includes("COT")) return -5;
    if (u === "CST" || u.includes("CENTRAL") || u === "MDT") return -6;
    if (u === "MST" || u.includes("MOUNTAIN") || u === "PDT") return -7;
    if (u === "PST" || u.includes("PACIFIC")) return -8;
  }
  const fromPhone = detectTimezoneFromPhone(phoneFallback);
  if (fromPhone) return fromPhone.offsetHours;
  return 6;
}
function formatTimeInTimezone(utcMs, tz, phoneFallback, nowMs = Date.now()) {
  const offsetHours = getTimezoneOffsetHours(tz, phoneFallback);
  const localMs = utcMs + offsetHours * 3600 * 1e3;
  const localNowMs = nowMs + offsetHours * 3600 * 1e3;
  const d = new Date(localMs);
  const nowD = new Date(localNowMs);
  const h = d.getUTCHours().toString().padStart(2, "0");
  const m = d.getUTCMinutes().toString().padStart(2, "0");
  const timeStr = `${h}:${m}`;
  const sameDay = d.getUTCFullYear() === nowD.getUTCFullYear() && d.getUTCMonth() === nowD.getUTCMonth() && d.getUTCDate() === nowD.getUTCDate();
  const tmrwD = new Date(localNowMs + 24 * 3600 * 1e3);
  const isTomorrow = d.getUTCFullYear() === tmrwD.getUTCFullYear() && d.getUTCMonth() === tmrwD.getUTCMonth() && d.getUTCDate() === tmrwD.getUTCDate();
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const dayPrefix = sameDay ? "Today" : isTomorrow ? "Tomorrow" : `${months[d.getUTCMonth()]} ${d.getUTCDate()}`;
  const rawTzLabel = (tz || detectTimezoneFromPhone(phoneFallback)?.code || "BD").toUpperCase();
  const tzLabel = rawTzLabel === "BDT" ? "BD" : rawTzLabel;
  return `${dayPrefix} ${timeStr} ${tzLabel}`;
}
function parseScheduledTimeToMs(phrase, timezone, nowMs = Date.now(), phoneFallback) {
  if (!phrase || !phrase.trim()) return null;
  const p = phrase.toLowerCase().replace(/^follow-up:\s*/i, "").replace(/\blatter\b/g, "later").replace(/(\d{1,2})\s*:\s*(\d{2})/g, "$1:$2").trim();
  const inlineTzMatch = p.match(
    /\b((?:gmt|utc)\s*[+-]\d{1,2}(?::\d{2})?|est|pst|cst|mst|edt|pdt|cdt|mdt|gmt|bst|bdt|utc|cet|aest|aedt|awst|acst|nzst|ist|pkt|gst|ast|sgt|myt|pht|hkt|jst|kst)\b/i
  );
  const effectiveTz = inlineTzMatch ? inlineTzMatch[1].toUpperCase() : timezone;
  const tzOffsetHours = getTimezoneOffsetHours(effectiveTz, phoneFallback);
  const isoLocalMatch = phrase.trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (isoLocalMatch) {
    const yr = parseInt(isoLocalMatch[1], 10);
    const mo = parseInt(isoLocalMatch[2], 10) - 1;
    const dy = parseInt(isoLocalMatch[3], 10);
    const hr = isoLocalMatch[4] ? parseInt(isoLocalMatch[4], 10) : 15;
    const mn = isoLocalMatch[5] ? parseInt(isoLocalMatch[5], 10) : 0;
    const sc = isoLocalMatch[6] ? parseInt(isoLocalMatch[6], 10) : 0;
    return Math.round(Date.UTC(yr, mo, dy, hr, mn, sc) - tzOffsetHours * 3600 * 1e3);
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(p)) {
    const parsed = Date.parse(phrase);
    if (!Number.isNaN(parsed)) return parsed;
  }
  const relMatch = p.match(/(?:in|after)?\s*(\d+(?:\.\d+)?)\s*(hour|hr|minute|min|day|week)s?(?:\s+later)?/i);
  if (relMatch) {
    const val = parseFloat(relMatch[1]);
    const unit = relMatch[2].toLowerCase();
    if (unit.startsWith("min")) return Math.round(nowMs + val * 60 * 1e3);
    if (unit.startsWith("hour") || unit.startsWith("hr")) return Math.round(nowMs + val * 3600 * 1e3);
    if (unit.startsWith("day")) return Math.round(nowMs + val * 24 * 3600 * 1e3);
    if (unit.startsWith("week")) return Math.round(nowMs + val * 7 * 24 * 3600 * 1e3);
  }
  const localNowMs = nowMs + tzOffsetHours * 3600 * 1e3;
  const localDate = new Date(localNowMs);
  let explicitMonth = null;
  let explicitDay = null;
  const monthNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const monthMatch = p.match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})\b/i);
  const reverseMonthMatch = !monthMatch ? p.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/i) : null;
  const bareDateMatch = !monthMatch && !reverseMonthMatch ? p.match(/\b(?:on\s+(?:the\s+)?)?(\d{1,2})(?:\s*(?:st|nd|rd|th)?\s+date\b|\s*(?:tarik|tarikh)\b|\s*(?:st|nd|rd|th)\b)/i) : null;
  if (monthMatch) {
    explicitMonth = monthNames.indexOf(monthMatch[1].slice(0, 3).toLowerCase());
    explicitDay = parseInt(monthMatch[2], 10);
  } else if (reverseMonthMatch) {
    explicitDay = parseInt(reverseMonthMatch[1], 10);
    explicitMonth = monthNames.indexOf(reverseMonthMatch[2].slice(0, 3).toLowerCase());
  } else if (bareDateMatch) {
    const dayNum = parseInt(bareDateMatch[1], 10);
    if (dayNum >= 1 && dayNum <= 31) {
      explicitDay = dayNum;
      explicitMonth = localDate.getUTCMonth();
      if (dayNum < localDate.getUTCDate()) {
        explicitMonth = (explicitMonth + 1) % 12;
      }
    }
  }
  let dayOffset = 0;
  if (p.includes("yesterday")) {
    dayOffset = -1;
  } else if (p.includes("day after tomorrow")) {
    dayOffset = 2;
  } else if (p.includes("tomorrow")) {
    dayOffset = 1;
  } else if (p.includes("next week")) {
    dayOffset = 7;
  } else if (explicitMonth === null) {
    const days = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
    for (let i = 0; i < 7; i++) {
      if (p.includes(days[i])) {
        const curDay = localDate.getUTCDay();
        dayOffset = (i - curDay + 7) % 7;
        if (dayOffset === 0 && (p.includes("next") || localDate.getUTCHours() >= 18)) {
          dayOffset = 7;
        }
        break;
      }
    }
  }
  let hour = 15;
  let minute = 0;
  const ampmMatch = p.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);
  const colonMatch = p.match(/\b(\d{1,2}):(\d{2})\b/);
  const prepMatch = p.match(/(?:at|on|for|in|around|by|today|tomorrow)\s+(\d{1,2})(?::(\d{2}))?\b/i);
  if (ampmMatch) {
    let h = parseInt(ampmMatch[1], 10);
    const m = ampmMatch[2] ? parseInt(ampmMatch[2], 10) : 0;
    const mer = ampmMatch[3].toLowerCase();
    if (mer === "pm" && h < 12) h += 12;
    if (mer === "am" && h === 12) h = 0;
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      hour = h;
      minute = m;
    }
  } else if (colonMatch) {
    let h = parseInt(colonMatch[1], 10);
    const m = parseInt(colonMatch[2], 10);
    if (h >= 1 && h <= 8 && !colonMatch[1].startsWith("0")) h += 12;
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      hour = h;
      minute = m;
    }
  } else if (prepMatch) {
    let h = parseInt(prepMatch[1], 10);
    const m = prepMatch[2] ? parseInt(prepMatch[2], 10) : 0;
    if (h >= 1 && h <= 8 && !prepMatch[1].startsWith("0")) h += 12;
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      hour = h;
      minute = m;
    }
  } else if (p.includes("morning")) {
    hour = 10;
  } else if (p.includes("noon") || p.includes("afternoon")) {
    hour = 15;
  } else if (p.includes("evening")) {
    hour = 19;
  } else if (p.includes("night") || p.includes("tonight")) {
    hour = 20;
  }
  const targetLocal = new Date(localNowMs);
  if (explicitMonth !== null && explicitDay !== null) {
    targetLocal.setUTCMonth(explicitMonth, explicitDay);
  } else {
    targetLocal.setUTCDate(targetLocal.getUTCDate() + dayOffset);
  }
  targetLocal.setUTCHours(hour, minute, 0, 0);
  let targetUtcMs = targetLocal.getTime() - tzOffsetHours * 3600 * 1e3;
  if (explicitMonth === null && dayOffset === 0 && targetUtcMs <= nowMs - 15 * 60 * 1e3 && !p.includes("today") && !p.includes("yesterday")) {
    targetUtcMs += 24 * 3600 * 1e3;
  }
  return targetUtcMs;
}
function computeNextFollowupState(b, nowMs = Date.now()) {
  const curStatus = b.status || "lead";
  const curType = b.followup_type || "auto_day1";
  if (curType === "rejected" || curStatus === "not_interested" || curStatus === "fake_lead" || curStatus === "completed" || curStatus === "cancelled") {
    return {
      status: curStatus,
      followup_type: curType === "rejected" ? "rejected" : curType,
      next_followup_at: null,
      followup_interval_hours: 0
    };
  }
  if (curType === "call_reminder" || (curStatus === "booked" || curStatus === "confirmed") && (curType === "auto" || !b.followup_type)) {
    const callMs = b.call_time_ms || parseScheduledTimeToMs(b.scheduled_at, b.timezone, nowMs, b.phone || b.chat_id);
    let reminderAt = null;
    if (callMs) {
      const thirtyMinBefore = callMs - 30 * 60 * 1e3;
      if (thirtyMinBefore > nowMs) {
        reminderAt = thirtyMinBefore;
      } else if (callMs > nowMs - 10 * 60 * 1e3 && (!b.last_followup_at || b.last_followup_at < thirtyMinBefore)) {
        reminderAt = nowMs + 5e3;
      }
    }
    return {
      status: curStatus,
      followup_type: "call_reminder",
      next_followup_at: reminderAt,
      followup_interval_hours: 0
    };
  }
  if (curType === "client_date" && b.next_followup_at && b.next_followup_at > nowMs) {
    return {
      status: curStatus,
      followup_type: "client_date",
      next_followup_at: b.next_followup_at,
      followup_interval_hours: b.followup_interval_hours ?? 24
    };
  }
  if (curType === "custom_timer" && b.next_followup_at && b.next_followup_at > nowMs) {
    return {
      status: curStatus,
      followup_type: "custom_timer",
      next_followup_at: b.next_followup_at,
      followup_interval_hours: b.followup_interval_hours ?? 2
    };
  }
  const lastReplyMs = b.last_client_reply_at || b.created_at || nowMs;
  const elapsedHours = (nowMs - lastReplyMs) / (3600 * 1e3);
  const count = b.followup_count || 0;
  if (elapsedHours >= 24 * 21 || count >= 22) {
    return {
      status: "fake_lead",
      followup_type: "rejected",
      next_followup_at: null,
      followup_interval_hours: 0
    };
  }
  if (curType === "on_hold" || curType === "nurture") {
    const hrs = b.followup_interval_hours && b.followup_interval_hours > 0 ? b.followup_interval_hours : 48;
    return {
      status: curStatus,
      followup_type: curType,
      next_followup_at: nowMs + hrs * 3600 * 1e3,
      followup_interval_hours: hrs
    };
  }
  if (curType === "not_attended" || curStatus === "not_attended" || curType === "buy_soon" || curStatus === "buy_soon") {
    const hrs = b.followup_interval_hours && b.followup_interval_hours > 0 ? b.followup_interval_hours : 24;
    const effType = curType === "not_attended" || curStatus === "not_attended" ? "not_attended" : "buy_soon";
    return {
      status: curStatus,
      followup_type: effType,
      next_followup_at: nowMs + hrs * 3600 * 1e3,
      followup_interval_hours: hrs
    };
  }
  let intervalHours = 24;
  if (count === 0) {
    intervalHours = 2;
  } else if (count === 1) {
    intervalHours = 12;
  } else {
    intervalHours = 24;
  }
  return {
    status: curStatus,
    followup_type: "auto",
    next_followup_at: nowMs + intervalHours * 3600 * 1e3,
    followup_interval_hours: intervalHours
  };
}
function normalizeTimezoneMention(rawTz) {
  const u = rawTz.toUpperCase().trim();
  if (/^(?:GMT|UTC)\s*[+-]\d{1,2}/.test(u)) return u.replace(/\s+/g, "");
  if (u.includes("AUSTRAL") || u.includes("SYDNEY") || u.includes("MELBOURNE") || u === "AEST") return "AEST";
  if (u === "AEDT") return "AEDT";
  if (u === "AWST" || u.includes("PERTH")) return "AWST";
  if (u.includes("NEW ZEALAND") || u === "NZST") return "NZST";
  if (u.includes("BANGLADESH") || u.includes("DHAKA") || u.startsWith("BD")) return "BD";
  if (u.includes("INDIA") || u === "IST") return "IST";
  if (u.includes("PAKISTAN") || u === "PKT") return "PKT";
  if (u.includes("DUBAI") || u.includes("UAE") || u === "GST") return "GST";
  if (u.includes("SAUDI") || u === "AST") return "AST";
  if (u.includes("SINGAPORE") || u === "SGT") return "SGT";
  if (u.includes("MALAYSIA") || u === "MYT") return "MYT";
  if (u.includes("UK") || u.includes("LONDON") || u === "GMT") return "GMT";
  if (u === "UTC") return "UTC";
  if (u.includes("EUROPE") || u.includes("GERMAN") || u.includes("FRANCE") || u === "CET") return "CET";
  if (u.includes("EASTERN") || u === "EST" || u === "US" || u === "USA") return "EST";
  if (u === "EDT") return "EDT";
  if (u.includes("PACIFIC") || u === "PST") return "PST";
  if (u === "PDT") return "PDT";
  if (u.includes("CENTRAL") || u === "CST") return "CST";
  if (u === "CDT") return "CDT";
  if (u.includes("MOUNTAIN") || u === "MST") return "MST";
  return u;
}
var NAME_STOPWORDS = /* @__PURE__ */ new Set([
  "free",
  "busy",
  "available",
  "interested",
  "looking",
  "good",
  "fine",
  "great",
  "okay",
  "ok",
  "ready",
  "here",
  "back",
  "from",
  "in",
  "at",
  "on",
  "for",
  "with",
  "the",
  "and",
  "of",
  "to",
  "a",
  "an",
  "not",
  "just",
  "very",
  "so",
  "really",
  "currently",
  "still",
  "asking",
  "texting",
  "messaging",
  "calling",
  "booking",
  "trying",
  "going",
  "working",
  "running",
  "doing",
  "making",
  "creating",
  "editing",
  "need",
  "want",
  "happy",
  "glad",
  "sorry",
  "sure",
  "new",
  "old",
  "late",
  "out",
  "away",
  "traveling",
  "travelling",
  "thinking",
  "deciding",
  "ready",
  "done"
]);
function extractClientNameFromText(text) {
  const explicitMatch = text.match(/(?:my name is|name\s*[:=-])\s*([A-Za-z]{2,20}(?:\s+[A-Za-z]{2,20})?)/i);
  if (explicitMatch) {
    const tokens = explicitMatch[1].trim().split(/\s+/).filter((w) => !NAME_STOPWORDS.has(w.toLowerCase()));
    if (tokens.length > 0) return tokens.join(" ");
  }
  const iamMatch = text.match(/(?:\bI am|\bI'm|\bIm|\bi am|\bi'm)\s+([A-Z][a-z]{1,20}(?:\s+[A-Z][a-z]{1,20})?)/);
  if (iamMatch) {
    const tokens = iamMatch[1].trim().split(/\s+/).filter((w) => !NAME_STOPWORDS.has(w.toLowerCase()));
    if (tokens.length > 0) return tokens.join(" ");
  }
  return null;
}
function extractBookingDetails(text, history) {
  const normalizedText = text.replace(/\blatter\b/gi, "later").replace(/(\d{1,2})\s*:\s*(\d{2})/g, "$1:$2").replace(/\b(\d+)\s*(?:ghonta|ghanta|gonta)\s*(?:por|pore)?\b/gi, "$1 hours later").replace(/\b(\d+)\s*(?:minute|min)\s*(?:por|pore)\b/gi, "$1 minutes later").replace(/\b(kal|kaal|kalke)\b/gi, "tomorrow").replace(/\bporso\b/gi, "day after tomorrow");
  const emailRegex = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
  const emailMatch = normalizedText.match(emailRegex);
  let email = emailMatch ? emailMatch[0] : null;
  if (!email) {
    for (const h of history.slice(-4)) {
      if (h.role === "user") {
        const m = h.content.match(emailRegex);
        if (m) {
          email = m[0];
          break;
        }
      }
    }
  }
  const phoneRegex = /(?:\+?\d{1,4}[-.\s]?)?\(?\d{2,4}\)?[-.\s]?\d{3,4}[-.\s]?\d{3,4}\b/;
  const phoneMatch = normalizedText.match(phoneRegex);
  const phone = phoneMatch && phoneMatch[0].replace(/\D/g, "").length >= 7 ? phoneMatch[0].trim() : null;
  const clientName = extractClientNameFromText(normalizedText);
  const timePhraseRegex = /(?:(?:in|after)?\s*\d+(?:\.\d+)?\s*(?:hour|hr|minute|min|day|week)s?(?:\s+later)?|(?:next\s+)?(?:tomorrow|today|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?:\s+(?:at\s+|in\s+)?(?:\d{1,2}:\d{2}\s*(?:am|pm)?|\d{1,2}\s*(?:am|pm)|morning|evening|afternoon|noon|night))?|\b(?:on\s+(?:the\s+)?)?\d{1,2}(?:\s*(?:st|nd|rd|th)?\s+date\b|\s*(?:tarik|tarikh)\b|\s*(?:st|nd|rd|th)\b)(?:\s+(?:at\s+|in\s+)?(?:\d{1,2}(?::\d{2})?\s*(?:am|pm)?))?|\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?(?:\s+(?:at\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm)?)?|\b\d{1,2}:\d{2}\s*(?:am|pm)?\b|\b\d{1,2}\s*(?:am|pm)\b|\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?(?:\s+(?:at\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm)?)?)/i;
  const timePhraseMatch = normalizedText.match(timePhraseRegex);
  let time = null;
  if (timePhraseMatch) {
    const rawMatched = timePhraseMatch[0].trim();
    const isBareUnitWithoutCue = /^\d+(?:\.\d+)?\s*(?:hour|hr|minute|min|day|week)s?$/i.test(rawMatched) && !/\b(later|free|msg|message|text|knock|talk|call|ping|remind|follow\s*up|followup|back)\b/i.test(normalizedText);
    if (!isBareUnitWithoutCue) {
      const dayPrefixMatch = normalizedText.match(/\b(today|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i);
      if (dayPrefixMatch && !rawMatched.toLowerCase().includes(dayPrefixMatch[1].toLowerCase())) {
        time = `${dayPrefixMatch[1]} ${rawMatched}`;
      } else {
        time = rawMatched;
      }
    }
  }
  if (!time) {
    const looseTime = /(tomorrow|today|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\b\d{1,2}\s*(am|pm)\b|\b\d{1,2}\s*date\b|\b\d{1,2}\s*tarik\b|evening|morning|next week)/i;
    const looseMatch = normalizedText.match(looseTime);
    if (looseMatch) {
      const sentence = normalizedText.split(/[.?!,\n]/).find((s) => looseTime.test(s));
      time = sentence ? sentence.trim() : looseMatch[0].trim();
    }
  }
  const tzRegex = /\b((?:GMT|UTC)\s*[+-]\d{1,2}(?::\d{2})?|EST|PST|CST|MST|EDT|PDT|CDT|MDT|GMT|BST|BDT|UTC|CET|AEST|AEDT|AWST|ACST|NZST|IST|PKT|GST|AST|SGT|MYT|PHT|HKT|JST|KST|(?:Australi(?:an|a)|Sydney|Melbourne|Dhaka|Bangladesh|BD|UK|London|India|Pakistan|Dubai|UAE|Eastern|Pacific|Central|Mountain)\s+time(?:\s*zone)?)\b/i;
  const tzMatch = normalizedText.match(tzRegex);
  const timezone = tzMatch ? normalizeTimezoneMention(tzMatch[1]) : null;
  const textWithoutEmails = normalizedText.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "");
  const siteRegex = /(?:https?:\/\/)?(?:www\.)?([a-zA-Z0-9-]+\.(?:com|org|io|net|co|app|agency|tv|dev)|youtube\.com\/@[a-zA-Z0-9_.-]+|instagram\.com\/[a-zA-Z0-9_.-]+)/i;
  const siteMatch = textWithoutEmails.match(siteRegex);
  const rawSite = siteMatch ? siteMatch[0] : null;
  const ignoredSiteDomains = /^(?:https?:\/\/)?(?:www\.)?(?:meet\.google\.com|zoom\.us|calendly\.com|wa\.me|whatsapp\.com|vidmox\.(?:pages\.dev|online|com)|gmail\.com|yahoo\.com|hotmail\.com|outlook\.com)/i;
  const companyOrWebsite = rawSite && !ignoredSiteDomains.test(rawSite) ? rawSite : null;
  const lower = normalizedText.toLowerCase();
  const hasExplicitCallWord = /\b(book|call|meet|meeting|zoom|schedule|slot)\b/i.test(lower);
  const hasFollowupKnockCue = /\b(knock|msg|message|text|ping|remind|follow\s*up|followup|check\s*back|reach\s*out|busy\s+now|busy\s+right\s+now|talk\s+later|chat\s+later)\b/i.test(lower);
  const isRelativeDelayPhrase = /\b\d+(?:\.\d+)?\s*(?:minute|min|hour|hr|day|week)s?\s+later\b/i.test(lower) || /\b(?:in|after)\s+\d+(?:\.\d+)?\s*(?:minute|min|hour|hr)s?\b/i.test(lower);
  const isClientChoiceFollowup = Boolean(time) && !email;
  const isRescheduleRequest = !isClientChoiceFollowup && (Boolean(time) || Boolean(timezone)) && (lower.includes("change") || lower.includes("reschedule") || lower.includes("move") || lower.includes("shift") || lower.includes("instead") || lower.includes("postpone") || lower.includes("another time") || lower.includes("new time") || lower.includes("make it") || lower.includes("make in") || lower.startsWith("no ") || lower.startsWith("no,"));
  let inferredStatus = null;
  let inferredFollowupType = null;
  if (/\b(not interested|no interest|stop messaging|don't message|dont message|remove me|unsubscribe|don't need|dont need|no need|already hired|already have an editor)\b/i.test(lower)) {
    inferredStatus = "not_interested";
    inferredFollowupType = "rejected";
  } else if (/\b(missed the call|missed our call|sorry i missed|couldn't join|couldnt join|wasn't able to join)\b/i.test(lower)) {
    inferredStatus = "not_attended";
    inferredFollowupType = "not_attended";
  } else if (/\b(buy in a few days|start in a few days|start next week|buy next week|still deciding|thinking about the package|will order soon|buy soon)\b/i.test(lower)) {
    inferredStatus = "buy_soon";
    inferredFollowupType = "buy_soon";
  } else if (/\b(on hold|pause for now|maybe next month|not right now)\b/i.test(lower)) {
    inferredFollowupType = "on_hold";
  }
  const allUserText = [...history.filter((h) => h.role === "user").map((h) => h.content), normalizedText].join(" ").toLowerCase();
  const reqsList = [];
  if (allUserText.includes("short") || allUserText.includes("reel") || allUserText.includes("tiktok") || allUserText.includes("shorts")) {
    reqsList.push("Short-form (Reels/TikTok/Shorts)");
  }
  if (allUserText.includes("youtube") || allUserText.includes("long") || allUserText.includes("podcast") || allUserText.includes("vsl")) {
    reqsList.push("Long-form (YouTube/Podcasts)");
  }
  if (allUserText.includes("talking head") || allUserText.includes("coach") || allUserText.includes("course")) {
    reqsList.push("Talking-Head / Coaching");
  }
  if (allUserText.includes("agency") || allUserText.includes("white label") || allUserText.includes("whitelabel") || allUserText.includes("clients")) {
    reqsList.push("Agency White-Label");
  }
  if (allUserText.includes("motion") || allUserText.includes("vfx") || allUserText.includes("graphic") || allUserText.includes("cinematic")) {
    reqsList.push("Motion Graphics & FX");
  }
  if (allUserText.includes("real estate") || allUserText.includes("property")) {
    reqsList.push("Real Estate Niche");
  }
  if (allUserText.includes("ecom") || allUserText.includes("ad") || allUserText.includes("ugc")) {
    reqsList.push("Ad Creatives / E-com");
  }
  const volMatch = allUserText.match(/\b(\d{1,3})\s*(?:-\s*\d{1,3}\s*)?(?:videos?|reels?|shorts?|edits?)\s*(?:a|per|\/)?\s*(?:month|mo|week|wk|day)?\b/i);
  if (volMatch) {
    reqsList.push(`Volume: ~${volMatch[0].trim()}`);
  }
  const budgetDollarMatch = allUserText.match(/(?:\$\s*(\d{1,4})|(\d{1,4})\s*(?:\$|dollars?|usd))/i);
  if (budgetDollarMatch) {
    const amt = budgetDollarMatch[1] || budgetDollarMatch[2];
    if (!["29", "50", "230", "330", "530", "630", "1030", "1060", "2499"].includes(amt)) {
      reqsList.push(`Client Budget: ~$${amt} (Negotiable)`);
    }
  } else if (/\b(low budget|small budget|tight budget|negotiate|negotiable|discount|budget kom|kom dam)\b/i.test(allUserText)) {
    reqsList.push("Custom / Negotiable Budget");
  }
  if (allUserText.includes("trial") || allUserText.includes("kickstart") || /\b29\b/.test(allUserText)) {
    reqsList.push("Kickstart Trial ($29)");
  }
  if (allUserText.includes("growth") || /\b330\b/.test(allUserText)) {
    reqsList.push("Growth Package ($330)");
  }
  if (allUserText.includes("content engine") || allUserText.includes("hybrid")) {
    reqsList.push("Content Engine ($630)");
  }
  if (allUserText.includes("scale") || /\b630\b/.test(allUserText)) {
    reqsList.push("Scale Package ($630)");
  }
  if (allUserText.includes("advance") || /\b1,?060\b/.test(allUserText)) {
    reqsList.push("Advance Package ($1,060)");
  }
  if (allUserText.includes("premium") || /\b2,?499\b/.test(allUserText)) {
    reqsList.push("Premium Package ($2,499)");
  }
  if (allUserText.includes("website") || allUserText.includes("web design") || /\b50\b/.test(allUserText)) {
    reqsList.push("Website Development (from $50)");
  }
  const requirements = reqsList.length > 0 ? reqsList.join(", ") : "Video Editing Consultation";
  return {
    email,
    phone,
    time,
    timezone,
    companyOrWebsite,
    requirements,
    clientName,
    isClientChoiceFollowup,
    isRescheduleRequest,
    inferredStatus,
    inferredFollowupType
  };
}
function analyzeConversationMemory(params) {
  const { userContent, history, existing, bookingInfo, phoneTz, computedName } = params;
  const lower = userContent.toLowerCase();
  const userMsgs = history.filter((m) => m.role === "user");
  const assistantMsgs = history.filter((m) => m.role === "assistant");
  const allAssistantText = assistantMsgs.map((m) => m.content.toLowerCase()).join("\n");
  const alreadySharedPricing = allAssistantText.includes("$330") || allAssistantText.includes("$630") || allAssistantText.includes("growth plan");
  const alreadySharedPortfolio = allAssistantText.includes("vidmox.pages.dev/portfolio");
  const alreadySharedCalendly = allAssistantText.includes("calendly.com/armaan-gineus");
  const knownScope = bookingInfo.requirements !== "Video Editing Consultation" ? bookingInfo.requirements : existing?.requirements && existing.requirements !== "Video Editing Consultation" ? existing.requirements : null;
  const knownEmail = bookingInfo.email || existing?.email || null;
  const knownWebsite = bookingInfo.companyOrWebsite || existing?.company_or_website || null;
  const knownScheduledAt = existing?.scheduled_at || null;
  let detectedIntent = "GENERAL CONVERSATION / DISCOVERY";
  let nextSalesObjective = "";
  const isLowBudgetOrPriceNegotiation = /(?:\$\s*\d{1,3}\b|\b\d{1,3}\s*\$|\b\d{1,3}\s*(?:dollars?|usd)\b|\b(?:expensive|high|out of budget|low budget|small budget|tight budget|budget|cheaper|discount|lower price|too much|cant afford|can't afford|negotiate|negotiable|budget kom|kom dam)\b)/i.test(
    lower
  );
  if (bookingInfo.inferredStatus === "not_interested") {
    detectedIntent = "CLIENT DECLINING / NOT INTERESTED";
    nextSalesObjective = "Be 100% polite, warm, and zero-pressure ('Totally understand! Thanks for letting me know, and feel free to reach out anytime in the future if your editing needs change.'). Do NOT pitch or push.";
  } else if (bookingInfo.isClientChoiceFollowup && bookingInfo.time) {
    detectedIntent = `CLIENT BUSY / WILL TALK AT SPECIFIED TIME (${bookingInfo.time})`;
    nextSalesObjective = "Acknowledge warmly without any pressure. Confirm you've noted their time and will check back in with them then.";
  } else if (/\b(are you a bot|are you ai|is this a bot|automated|chatting with a bot|real person)\b/i.test(lower)) {
    detectedIntent = "ASKING IF YOU ARE HUMAN OR AI";
    nextSalesObjective = "Reassure them warmly and naturally like a real human at your desk ('Haha no, I'm Nyra from the Vidmox team! Just at my desk right now so I reply fast.') and continue helping with their videos.";
  } else if (/\b(fraud|scam|fake|genuine|genune|real agency|trust|client er number|client number|talk with your client)\b/i.test(lower)) {
    detectedIntent = "TRUST / VERIFICATION / ASKING FOR CLIENT PROOF";
    nextSalesObjective = "Respond warmly, empathetically, and concisely like a real human (2\u20133 sentences max): explain that we keep our clients' personal phone numbers private for NDA/privacy reasons, share our verified client reviews page (https://vidmox.pages.dev/reviews) and portfolio (https://vidmox.pages.dev/portfolio), and invite them to jump on a quick 10-minute live video call with our Sales Executive or CEO right now so they can meet our team face-to-face.";
  } else if (isLowBudgetOrPriceNegotiation) {
    detectedIntent = "LOW BUDGET / CUSTOM BUDGET OFFER / NEGOTIATION";
    nextSalesObjective = "Genuinely reassure the client that our budget is negotiable! Never turn them away even if their budget is low (like '$10', '$100 for 20 videos', etc.). Warmly tell them that our Sales Executive or CEO can work out a special custom deal that fits their budget and editing volume, and invite them to book a quick 10\u201315 minute call with our Sales Executive or CEO right now (ask what day/time and email works best for them).";
  } else if (/\b(free sample|free trial|free test|free edit|sample edit|test edit|try first)\b/i.test(lower)) {
    detectedIntent = "ASKING FOR FREE SAMPLE / TRIAL EDIT";
    nextSalesObjective = "Explain warmly that because we assign a dedicated senior editor and PM to every project, we offer a risk-free $29 Kickstart Trial (https://vidmox.pages.dev/29-video) with unlimited revisions \u2014 or we can hop on a quick 10\u201315 minute call with our Sales Executive or CEO first to show live edits in their niche. Ask which they prefer.";
  } else if (/\b(price|pricing|cost|how much|package|plan|rate|charge|per video|monthly)\b/i.test(lower)) {
    detectedIntent = "ASKING ABOUT PRICING / PACKAGES";
    nextSalesObjective = knownScope ? `The client is asking about pricing and you already know their interest (${knownScope}). Recommend the matching live-site package ($330 Growth for 30 Shorts, $630 Content Engine for 4 Long-form + 30 Shorts, $630 Scale for 60 Shorts or 6\u20138 YouTube videos, $1,060 Advance for agencies, plus $29 Trial and websites from $50 \u2014 remember our pricing is flat packages, NOT monthly / NOT /mo, and budget is genuinely negotiable) and ask what day/time works for a quick 15-minute call with our Sales Executive or CEO.` : `Give a clear, concise overview of our main packages ($330 Growth for 30 short-form videos, $630 Content Engine/Scale, $1,060 Advance for agencies, $29 Trial edit, and negotiable custom budgets \u2014 remember our pricing is flat packages, NOT monthly / NOT /mo) and ask what type of videos they mainly want edited.`;
  } else if (/\b(portfolio|sample|work|previous edit|example|show me|quality|reel|demo)\b/i.test(lower)) {
    detectedIntent = "ASKING FOR PORTFOLIO / PREVIOUS WORK";
    nextSalesObjective = "Share https://vidmox.pages.dev/portfolio (and https://vidmox.pages.dev/premium-portfolio if they want high-end motion graphics) and ask what style of videos they are currently creating so you can point out the best match.";
  } else if (/\b(turnaround|how fast|delivery time|revisions|workflow|how does it work|how do i send|footage|slack)\b/i.test(lower)) {
    detectedIntent = "ASKING ABOUT WORKFLOW / TURNAROUND / REVISIONS";
    nextSalesObjective = "Explain clearly: 24-hour average turnaround on short-form first drafts (24\u201348h for long-form), unlimited revisions, dedicated editor + PM on WhatsApp/Slack, and a 60-second intake brief (https://vidmox.pages.dev/intake). Then ask if they'd like to hop on a quick 15-min call to see how we'd plug into their workflow.";
  } else if (existing?.status === "booked" || existing?.status === "confirmed") {
    detectedIntent = "CLIENT HAS A BOOKED CALL";
    nextSalesObjective = knownEmail ? `Their call is already scheduled for ${knownScheduledAt || "their chosen slot"} and we have their email (${knownEmail}). Do NOT pitch or ask them to book again \u2014 just confirm warmly or answer their question.` : `Their call time is set for ${knownScheduledAt || "their chosen slot"}, but we still need their email address for the calendar invite. Politely ask for their best email address.`;
  } else if (!knownScope) {
    detectedIntent = userMsgs.length === 0 ? "FIRST CONTACT / NEW LEAD" : "EARLY DISCOVERY";
    nextSalesObjective = "Answer what the client just asked warmly and ask ONE natural discovery question to learn what kind of videos they create (Reels/Shorts vs. YouTube long-form) and roughly how many per month.";
  } else {
    detectedIntent = "QUALIFIED LEAD \u2014 READY TO GUIDE TO CALL";
    nextSalesObjective = `You already know their video scope (${knownScope}). Build on what they just said without re-asking what videos they make, and smoothly invite them to a quick 15-minute strategy call with our Sales Executive or CEO (ask what day/time and email works best for them).`;
  }
  const recentClientQuotes = userMsgs.slice(-3).map((m) => `"${m.content.slice(0, 120)}"`).join(" -> ");
  const antiRepeatRules = [];
  if (alreadySharedPricing && !/\b(price|pricing|cost|how much|plan|package)\b/i.test(lower)) {
    antiRepeatRules.push("You ALREADY shared pricing earlier in this chat \u2014 do NOT repeat the full pricing list again.");
  }
  if (alreadySharedPortfolio && !/\b(portfolio|sample|work|example|link)\b/i.test(lower)) {
    antiRepeatRules.push("You ALREADY shared the portfolio link earlier \u2014 do NOT paste the portfolio URL again.");
  }
  if (alreadySharedCalendly && !/\b(link|calendly|where)\b/i.test(lower)) {
    antiRepeatRules.push("You ALREADY sent the Calendly link earlier \u2014 instead of pasting the link again, just ask what time works best for them right here.");
  }
  if (knownScope) {
    antiRepeatRules.push(`You ALREADY know their video scope (${knownScope}) \u2014 do NOT ask "What kind of videos do you need edited?" again; reference their ${knownScope} naturally.`);
  }
  return [
    `\u2022 Client Name: ${computedName !== "New Lead" ? computedName : "Not shared yet (ask naturally when booking)"}`,
    `\u2022 Country & Local Timezone (from phone): ${phoneTz ? `${phoneTz.country} \u2014 ${phoneTz.label}` : existing?.timezone || "BD (GMT+6)"}`,
    `\u2022 Remembered Video Scope / Niche: ${knownScope || "Not discovered yet \u2014 find out if they need Shorts/Reels, YouTube long-form, or Agency White-Label"}`,
    `\u2022 Remembered Email: ${knownEmail || "Not collected yet \u2014 needed to send calendar invite"}`,
    `\u2022 Remembered Website/Channel: ${knownWebsite || "Not shared yet"}`,
    `\u2022 Conversation Depth: ${userMsgs.length + 1} client message(s), ${assistantMsgs.length} prior replies from you${existing?.followup_count ? `, ${existing.followup_count} follow-up(s) sent` : ""}.`,
    recentClientQuotes ? `\u2022 What Client Said Previously: ${recentClientQuotes}` : "",
    `\u2022 Current Client Intent: ${detectedIntent}`,
    antiRepeatRules.length > 0 ? `\u2022 Anti-Repetition Memory: ${antiRepeatRules.join(" ")}` : "",
    `\u2022 WHAT TO TALK ABOUT RIGHT NOW: ${nextSalesObjective}`
  ].filter(Boolean).join("\n");
}
function getNaturalFallbackFollowupText(b) {
  const type = b.followup_type || "auto";
  const count = b.followup_count || 0;
  if (count >= 22 || type === "rejected" || b.status === "not_interested" || b.status === "fake_lead") {
    return null;
  }
  if (b.custom_followup_msg && b.custom_followup_msg.trim()) {
    return b.custom_followup_msg.trim();
  }
  const firstName = extractFirstName(b.client_name);
  const useName = Boolean(firstName && count % 2 === 0);
  const hasSpecificReq = Boolean(b.requirements && b.requirements !== "Video Editing Consultation");
  const reqTopic = hasSpecificReq ? b.requirements : "your video content";
  const greetHi = useName ? `Hi ${firstName}!` : `Hi!`;
  const greetHey = useName ? `Hey ${firstName}!` : `Hey!`;
  if (type === "client_date") {
    const cleanTime = b.scheduled_at ? b.scheduled_at.replace(/^Follow-up:\s*/i, "") : "";
    if (useName) {
      return `Hi ${firstName}! Hope you're doing well. You mentioned checking in around now${cleanTime ? ` (${cleanTime})` : ""} \u2014 would now be a good time to chat about ${reqTopic}?`;
    }
    return `Hope you're doing well! Following up as you mentioned checking in around now${cleanTime ? ` (${cleanTime})` : ""} \u2014 would now be a good time to chat about ${reqTopic}?`;
  }
  if (type === "custom_timer" || type === "custom") {
    if (b.notes?.trim()) {
      if (useName) {
        return `Hey ${firstName}! Following up regarding ${b.notes.trim()}. Would you like to arrange a quick call or have any questions I can answer for you?`;
      }
      return `Following up regarding ${b.notes.trim()}. Would you like to arrange a quick call or have any questions I can answer for you? Happy to help!`;
    }
    if (useName) {
      return `Hey ${firstName}! Following up as promised to see if you had any questions about ${reqTopic} or if you're ready to schedule a quick strategy call? Happy to help!`;
    }
    return `Following up as promised to see if you had any questions about ${reqTopic} or if you're ready to schedule a quick strategy call? Happy to help!`;
  }
  if (type === "on_hold") {
    if (useName) {
      return `Hey ${firstName}! Hope you're doing well. Just checking in to see if you're ready to unpause video editing with us or if you have any questions on how our dedicated team works? Happy to help whenever you're ready!`;
    }
    return `Hope you're doing well! Just checking in to see if you're ready to unpause video editing with us or if you have any questions on our editing team? Happy to help whenever you're ready!`;
  }
  if (type === "not_attended" || b.status === "not_attended") {
    if (useName) {
      return `Hey ${firstName}! Hope everything is okay. Sorry we missed each other on our scheduled call earlier! Would you like to reschedule for tomorrow or later this week? Let me know what day and time works best for you!`;
    }
    return `Hope everything is okay! Sorry we missed each other on our scheduled call earlier. Would you like to reschedule for tomorrow or later this week? Let me know what day and time works best for you!`;
  }
  if (type === "buy_soon" || b.status === "buy_soon") {
    if (useName) {
      return `Hey ${firstName}! Hope you're having a great week. Just wanted to follow up and see if you had any questions on our editing workflow before getting started? Happy to help whenever you're ready!`;
    }
    return `Hope your week is going great! Just wanted to follow up and see if you had any questions on our editing workflow before getting started? Happy to help whenever you're ready!`;
  }
  if (type === "nurture") {
    if (useName) {
      return `Hey ${firstName}! Wanted to share a few recent video edits we produced for creators in your niche: https://vidmox.pages.dev/portfolio. Let me know if you'd like us to create a sample for your content or jump on a quick 15-minute call!`;
    }
    return `Wanted to share a few recent video edits we produced for creators in your niche: https://vidmox.pages.dev/portfolio. Let me know if you'd like to test a sample edit or jump on a quick 15-minute call!`;
  }
  if (type === "call_reminder" || b.status === "booked" || b.status === "confirmed") {
    let minsText = "30 minutes";
    if (b.call_time_ms && b.call_time_ms > Date.now()) {
      const diffMins = Math.max(1, Math.round((b.call_time_ms - Date.now()) / 6e4));
      if (diffMins <= 35) minsText = `${diffMins} minute${diffMins === 1 ? "" : "s"}`;
    }
    const opener = firstName ? `Hi ${firstName}!` : `Hi!`;
    return `${opener} Just a quick reminder that you have your video strategy meeting with our team in ${minsText}${b.scheduled_at ? ` (${b.scheduled_at})` : ""}. Looking forward to speaking with you!`;
  }
  const autoTemplates = [
    // 0 (1st follow-up / 2h later) - even: uses name
    `${greetHey} Just following up on my earlier message \u2014 curious if you're currently focused on short-form (Reels/TikTok/Shorts) or YouTube long-form content right now?`,
    // 1 (2nd follow-up / 12h later) - odd: NO name
    `Quick question \u2014 how many videos are you looking to produce each month? Most creators and brands we work with were spending 15+ hours a week editing before handing it over to our team.`,
    // 2 (3rd follow-up / Day 2 / 24h later) - even: uses name
    `${greetHi} Wanted to share a quick peek at some recent video edits we produced (https://vidmox.pages.dev/portfolio). We can replicate any style your brand needs!`,
    // 3 (4th follow-up / Day 3 / 24h later) - odd: NO name
    `If you have a quick raw video clip ready, we'd be happy to edit a sample video for you so you can see our editing quality and turnaround firsthand. Let me know if you'd like to test that!`,
    // 4 (5th follow-up / Day 4 / 24h later) - even: uses name
    `${greetHey} Hope your week is going smoothly! Just checking in \u2014 are you still looking to outsource your video editing this month, or did you already get that taken care of?`,
    // 5 (6th follow-up / Day 5 / 24h later) - odd: NO name
    `Quick note on workflow \u2014 with our setup, you get a dedicated editor and project manager right on WhatsApp or Slack. You just drop your raw clips into Google Drive or Dropbox and get polished, ready-to-post edits back in 24\u201348 hours with unlimited revisions.`,
    // 6 (7th follow-up / Day 6 / 24h later) - even: uses name
    `${greetHi} Would 10\u201315 minutes on a quick call with our CSO Armaan help map out the best strategy for your videos? You can grab a time that fits your schedule: https://calendly.com/armaan-gineus/30min`,
    // 7 (8th follow-up / Day 7 / 24h later) - odd: NO name
    `It's been a week since you reached out. Just wanted to see if video editing is still on your radar, or if you've already got another solution in place?`,
    // 8 (9th follow-up / Day 8 / 24h later) - even: uses name
    `${greetHey} One thing our clients love is our unlimited revisions policy \u2014 we keep refining your video until it's 100% on-brand and ready to publish. No extra fees or hourly charges.`,
    // 9 (10th follow-up / Day 9 / 24h later) - odd: NO name
    `Whether you need Reels, YouTube long-form, VSLs, podcast cutdowns, or a clean creator website, our team has handled 500+ edits across tech, finance, fitness, and coaching. Let me know if you'd like to see samples from your exact niche!`,
    // 10 (11th follow-up / Day 10 / 24h later) - even: uses name
    `${greetHi} If you have a raw video clip ready, feel free to drop a link right here \u2014 we can do a quick video audit and give you feedback on hooks, pacing, and retention improvements for free.`,
    // 11 (12th follow-up / Day 11 / 24h later) - odd: NO name
    `Hope business is running smoothly. Just a gentle nudge in case you're still looking to outsource your video editing and get back 15+ hours each week.`,
    // 12 (13th follow-up / Day 12 / 24h later) - even: uses name
    `${greetHey} Still here to help whenever you're ready to ramp up your content engine! Feel free to ping back anytime.`,
    // 13 (14th follow-up / Day 13 / 24h later) - odd: NO name
    `Following up to see if you have any questions on how our dedicated editor and project manager integrate with your workflow? Happy to jump on a quick call or chat right here.`,
    // 14 (15th follow-up / Day 14 / 24h later) - even: uses name
    `${greetHi} 2-week check-in \u2014 if the timing isn't right this month, no worries at all! Just let me know if you'd prefer I follow up next month instead.`,
    // 15 (16th follow-up / Day 15 / 24h later) - odd: NO name
    `I know how busy running content and business gets. Should I keep your file active for editing support, or is this not a priority right now?`,
    // 16 (17th follow-up / Day 16 / 24h later) - even: uses name
    `${greetHey} If you ever need an overflow editing team for a high-volume launch or rush project (24h turnaround), keep VIDMOX in your back pocket. Always happy to step in on short notice.`,
    // 17 (18th follow-up / Day 17 / 24h later) - odd: NO name
    `Leaving our portfolio link handy in case you want to check out our recent edits for inspiration: https://vidmox.pages.dev/portfolio`,
    // 18 (19th follow-up / Day 18 / 24h later) - even: uses name
    `${greetHi} Quick question \u2014 if you decided to hold off on editing for now, was it due to turnaround time, editing style, or budget? Would love your honest thoughts so we can improve!`,
    // 19 (20th follow-up / Day 19 / 24h later) - odd: NO name
    `CSO Armaan still has a couple of slots open this week if you'd like a quick 10-minute strategy chat: https://calendly.com/armaan-gineus/30min`,
    // 20 (21st follow-up / Day 20 / 24h later) - even: uses name
    `${greetHey} I don't want to clutter your WhatsApp inbox, so I'll be closing out our active follow-up thread tomorrow. Just wanted to give you one last heads-up!`,
    // 21 (22nd follow-up / Day 21 / 24h later - final breakup) - odd: NO name
    `Closing out your inquiry for now. Wishing you massive success with your content! If you ever need editing support down the road, just text back right here anytime. Cheers!`
  ];
  return autoTemplates[Math.min(count, autoTemplates.length - 1)];
}
function generateFollowupText(b) {
  return getNaturalFallbackFollowupText(b);
}
async function generateSmartFollowupMessage(env, b, nowMs = Date.now()) {
  const count = b.followup_count || 0;
  const type = b.followup_type || "auto";
  if (count >= 22 || type === "rejected" || b.status === "not_interested" || b.status === "fake_lead" || b.status === "completed" || b.status === "cancelled") {
    return null;
  }
  if (b.custom_followup_msg && b.custom_followup_msg.trim()) {
    return b.custom_followup_msg.trim();
  }
  if (type === "call_reminder" || b.status === "booked" || b.status === "confirmed") {
    return getNaturalFallbackFollowupText(b);
  }
  if (type === "client_date") {
    return getNaturalFallbackFollowupText(b);
  }
  const rawChat = (b.chat_id || "").trim();
  const cleanDigits = (b.phone || (rawChat.includes("@") ? rawChat.split("@")[0] : rawChat)).replace(/\D/g, "");
  const jid = cleanDigits.length >= 7 ? `${cleanDigits}@s.whatsapp.net` : null;
  let history = [];
  try {
    const candidates = Array.from(
      new Set(
        [
          rawChat,
          jid,
          cleanDigits.length >= 7 ? `${cleanDigits}@s.whatsapp.net` : null,
          cleanDigits.length >= 7 ? `${cleanDigits}@lid` : null
        ].filter((x) => Boolean(x))
      )
    );
    if (candidates.length > 0) {
      const placeholders = candidates.map(() => "?").join(",");
      const exactRows = await env.DB.prepare(
        `SELECT role, content, sender_name FROM messages
         WHERE chat_id IN (${placeholders})
         ORDER BY created_at DESC LIMIT 20`
      ).bind(...candidates).all();
      history = (exactRows.results || []).reverse();
    }
    if (history.length === 0 && cleanDigits.length >= 8) {
      const rows = await env.DB.prepare(
        `SELECT role, content, sender_name FROM messages
         WHERE chat_id LIKE ?
         ORDER BY created_at DESC LIMIT 20`
      ).bind(`%${cleanDigits.slice(-8)}%`).all();
      history = (rows.results || []).reverse();
    }
  } catch (err) {
    console.warn("Failed fetching conversation messages for smart follow-up:", err);
  }
  if (history.length > 0) {
    try {
      const s = await getSettings(env);
      const provider = getProvider(s.provider);
      const firstName = extractFirstName(b.client_name) || "";
      const msgCount = history.length;
      const systemPrompt = `You are Nyra Rose, a friendly, ultra-human and warm client onboarding specialist at VIDMOX (a premium video editing agency).
Your task is to write a single, natural WhatsApp follow-up message to this client based on the actual conversation history.

CONVERSATION CONTEXT & RULES:
1. BOTH PARTIES CONVERSATION HISTORY (${msgCount} message${msgCount === 1 ? "" : "s"} total):
   - You are provided with the conversation between BOTH parties (VIDMOX/Nyra and the Client).
   - If there are only a few messages (e.g. 1 to 7 messages total), adapt and follow up based on exactly what was discussed so far.
   - If the client asked a question or expressed an interest (e.g. samples, YouTube, Reels, turnaround, raw footage), follow up directly and naturally on that topic.
   - If VIDMOX sent a welcome/intro message and the client hasn't replied yet, send a gentle, warm check-in without pressure.

2. ABSOLUTELY ZERO REPETITIVE PRICE RECITAL:
   - NEVER repeatedly dump package prices ($330 Growth, $630 Content Engine, $1,060 Advance).
   - Do NOT list dollar amounts or packages unless the client's immediate last question was explicitly asking for pricing and hasn't been answered.

3. TONE & LENGTH:
   - 100% human, casual, warm, and conversational \u2014 just like a real person texting on WhatsApp.
   - Short: 1 to 2 sentences (maximum 3 sentences).
   - Do NOT use generic robotic openers or signatures.

4. CURRENT FOLLOW-UP STAGE:
   - Stage count: ${count}
   - Follow-up #0 (2h after initial contact): Check in casually on their content goals or their last message.
   - Follow-up #1 (12h later): Offer to share 1-2 relevant portfolio samples (https://vidmox.pages.dev/portfolio) or a quick test edit.
   - Follow-ups #2 to #20 (Daily 24h intervals): Thoughtful check-ins, offer a quick 10-min strategy call with CSO Armaan (https://calendly.com/armaan-gineus/30min), or discuss workflow/raw footage.
   - Follow-up #21 (Final breakup): Polite, graceful goodbye wishing them the best with their content.

5. OUTPUT FORMAT:
   - Return ONLY the exact WhatsApp message text to send. No quotation marks, no markdown headers, no explanations.`;
      const conversationText = history.map((m, idx) => {
        const isMe = m.role === "assistant";
        const speaker = isMe ? "Nyra Rose (VIDMOX)" : b.client_name || m.sender_name || "Client";
        return `[#${idx + 1}] ${speaker}: ${m.content.trim()}`;
      }).join("\n");
      const userPrompt = `Client Name: ${b.client_name || "Client"}
Client Phone: ${b.phone || cleanDigits || rawChat || "N/A"}
Follow-Up Count: ${count}
Notes / Requirements: ${b.requirements || b.notes || "Video editing inquiry"}

--- CONVERSATION HISTORY (${msgCount} message${msgCount === 1 ? "" : "s"} between both Nyra & Client) ---
${conversationText}
------------------------------------------------------------------------------------------------

Generate the natural, human follow-up message to send right now:`;
      const aiOut = await provider.generate(env, {
        model: s.model,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt }
        ],
        maxTokens: 120,
        temperature: 0.6
      });
      if (aiOut.neurons && aiOut.neurons > 0) {
        await addUsage(env, aiOut.neurons).catch(() => {
        });
      }
      const cleaned = (aiOut.text || "").trim().replace(/^["']|["']$/g, "").trim();
      if (cleaned.length >= 15) {
        return cleaned;
      }
    } catch (err) {
      if (err instanceof NeuronQuotaExceededError) {
        console.warn("Smart follow-up AI skipped: Daily 10,000 Free Neurons limit reached.");
      } else {
        console.warn("AI smart follow-up generation failed, falling back to natural template:", err);
      }
    }
  }
  return getNaturalFallbackFollowupText(b);
}
async function syncBookingToTodo(env, b, nowMs = Date.now()) {
  if (!b) return;
  const rawEffTz = (b.timezone || detectTimezoneFromPhone(b.phone || b.chat_id)?.code || "BD").toUpperCase();
  const effTz = rawEffTz === "BDT" ? "BD" : rawEffTz;
  let formattedDue = b.scheduled_at || null;
  if (b.next_followup_at) {
    const localBdtStr = formatTimeInTimezone(b.next_followup_at, "BD", null, nowMs);
    if (effTz !== "BD") {
      const clientTzStr = formatTimeInTimezone(b.next_followup_at, effTz, b.phone || b.chat_id, nowMs);
      formattedDue = `${localBdtStr} (Client: ${clientTzStr})`;
    } else {
      formattedDue = localBdtStr;
    }
  }
  const defaultMsg = generateFollowupText(b);
  await upsertBookingTodo(env, b, formattedDue, defaultMsg);
}
async function processDueFollowups(env) {
  const now = Date.now();
  const [settings, quota, dueList, dueAiTodos] = await Promise.all([
    getSettings(env),
    getDailyNeuronStatus(env).catch(() => null),
    getDueFollowups(env, now).catch(() => []),
    getDueAiTodos(env, now).catch(() => [])
  ]);
  const enforceQuota = settings.autoStopAtFreeLimit !== false;
  let quotaPaused = Boolean(enforceQuota && quota?.limitReached);
  const outbound = [];
  for (const b of dueList) {
    const lastReplyMs = b.last_client_reply_at || b.created_at || now;
    const elapsedHours = (now - lastReplyMs) / (3600 * 1e3);
    if (b.status !== "booked" && b.status !== "confirmed" && b.followup_type !== "call_reminder" && elapsedHours >= 24 * 21) {
      const stopped = await updateBooking(env, b.id, {
        status: "fake_lead",
        followup_type: "rejected",
        next_followup_at: null,
        followup_interval_hours: 0
      });
      await syncBookingToTodo(env, stopped, now);
      continue;
    }
    const isZeroNeuronEssential = b.followup_type === "call_reminder" || b.status === "booked" || b.status === "confirmed" || b.followup_type === "client_date" || Boolean(b.custom_followup_msg?.trim());
    if (!isZeroNeuronEssential && enforceQuota) {
      if (quotaPaused) {
        continue;
      }
      const liveQ = await getDailyNeuronStatus(env).catch(() => null);
      if (liveQ?.limitReached) {
        quotaPaused = true;
        continue;
      }
    }
    const message = await generateSmartFollowupMessage(env, b, now);
    if (!message) {
      const cleared = await updateBooking(env, b.id, { next_followup_at: null });
      await syncBookingToTodo(env, cleared, now);
      continue;
    }
    const jid = resolveWhatsAppJid(b.chat_id, b.phone);
    const currentCount = b.followup_count || 0;
    const nextCount = currentCount + 1;
    let nextFollowupAt = null;
    let nextType = b.followup_type;
    let nextInterval = b.followup_interval_hours ?? 2;
    let nextStatus = b.status;
    if (nextCount >= 22 || elapsedHours >= 24 * 21) {
      nextStatus = "fake_lead";
      nextType = "rejected";
      nextFollowupAt = null;
      nextInterval = 0;
    } else if (b.followup_type === "call_reminder") {
      nextFollowupAt = null;
      nextType = "call_reminder";
      nextInterval = 0;
    } else if (b.followup_type === "on_hold" || b.followup_type === "nurture") {
      nextType = b.followup_type;
      nextInterval = b.followup_interval_hours && b.followup_interval_hours > 0 ? b.followup_interval_hours : 48;
      nextFollowupAt = now + nextInterval * 3600 * 1e3;
    } else if (b.followup_type === "not_attended" || b.status === "not_attended") {
      nextType = "not_attended";
      nextInterval = b.followup_interval_hours && b.followup_interval_hours > 0 ? b.followup_interval_hours : 24;
      nextFollowupAt = now + nextInterval * 3600 * 1e3;
    } else if (b.followup_type === "buy_soon" || b.status === "buy_soon") {
      nextType = "buy_soon";
      nextInterval = b.followup_interval_hours && b.followup_interval_hours > 0 ? b.followup_interval_hours : 24;
      nextFollowupAt = now + nextInterval * 3600 * 1e3;
    } else {
      if (nextCount === 1) {
        nextInterval = 12;
      } else {
        nextInterval = 24;
      }
      nextType = "auto";
      nextFollowupAt = now + nextInterval * 3600 * 1e3;
    }
    const updatedBooking = await updateBooking(env, b.id, {
      status: nextStatus,
      followup_type: nextType,
      followup_interval_hours: nextInterval,
      last_followup_at: now,
      followup_count: nextCount,
      next_followup_at: nextFollowupAt,
      custom_followup_msg: null
      // Clear one-time custom message so subsequent stage uses fresh template unless re-edited
    });
    await syncBookingToTodo(env, updatedBooking, now);
    if (jid) {
      outbound.push({ jid, text: message, bookingId: b.id });
      await insertMessage(env, {
        id: `followup:${crypto.randomUUID()}`,
        chat_id: jid,
        role: "assistant",
        sender: null,
        sender_name: "Nyra Rose",
        content: message,
        source: "whatsapp",
        model: "auto:followup",
        neurons: 0,
        created_at: now
      }).catch(() => {
      });
    }
  }
  for (const t of dueAiTodos) {
    const cleanPhone = (t.phone || "").replace(/[^0-9]/g, "");
    const msg = t.ai_message?.trim();
    if (cleanPhone.length < 7 || !msg) {
      await updateTodo(env, t.id, { completed: 1 });
      continue;
    }
    const jid = resolveWhatsAppJid(t.chat_id, t.phone) || `${cleanPhone}@s.whatsapp.net`;
    outbound.push({ jid, text: msg, bookingId: t.id });
    await Promise.all([
      updateTodo(env, t.id, { completed: 1, sent_at: now }),
      insertMessage(env, {
        id: `task:${crypto.randomUUID()}`,
        chat_id: jid,
        role: "assistant",
        sender: null,
        sender_name: "Nyra Rose",
        content: msg,
        source: "whatsapp",
        model: "auto:task",
        neurons: 0,
        created_at: now
      }).catch(() => {
      })
    ]);
  }
  return outbound;
}
function cleanWhatsAppReply(raw) {
  return raw.replace(/I don['’]t understand Bengali yet[^.\n]*\.(?:\s*I will send you a message when we can talk in Bengali\.)?\s*/gi, "").replace(/\[([^\]]+)\]\(mailto:([^)]+)\)/gi, "$2").replace(
    /\[([^\]]+)\]\((https?:\/\/[^)]+)\)/gi,
    (_, label, url) => label.trim().toLowerCase() === url.trim().toLowerCase() ? url : `${label} (${url})`
  ).replace(/\*\*([^*]+)\*\*/g, "*$1*").replace(/\s*🌹+\s*$/g, "").trim();
}
async function generateReply(env, s, rules, c) {
  const [history, userNotes, userTodos] = await Promise.all([
    recentMessages(env, c.chatId, Math.max(s.historyLimit || 20, 30), c.excludeId),
    getNotes(env, c.chatId).catch(() => []),
    getTodos(env, c.chatId, true).catch(() => [])
  ]);
  const guidelines = rules.filter((r) => r.type === "ai_guideline").map((r) => r.response);
  const notesText = userNotes.slice(0, 10).map((n) => n.content);
  const todosText = userTodos.slice(0, 10).map((t) => t.task);
  const nowMs = Date.now();
  const existing = await findLatestBookingForChat(env, c.chatId).catch(() => null);
  const phoneTz = detectTimezoneFromPhone(c.senderPhone || c.chatId);
  let bookingContext = "";
  const assistantMsgCount = history.filter((m) => m.role === "assistant").length;
  const isFirstContact = assistantMsgCount === 0;
  const isSecondContact = assistantMsgCount === 1;
  const lastAssistantContent = [...history].reverse().find((m) => m.role === "assistant")?.content || "";
  const alreadySentCalendlyMsg = lastAssistantContent.includes("calendly.com/armaan-gineus");
  const alreadySentNicheQuestion = lastAssistantContent.toLowerCase().includes("which niche") || lastAssistantContent.toLowerCase().includes("create content");
  if (isFirstContact && !alreadySentCalendlyMsg) {
    bookingContext += `[FIRST CONTACT \u2014 OPENING SEQUENCE]: This is the first time this client has contacted us. Your reply MUST be: "Its Nyra rose here from vidmox would love to help you with your videos. Can i know around which niche you are looking to create content?" Do NOT add anything else to this message. Do NOT send the Calendly link again if it was already sent.`;
  } else if ((isFirstContact || isSecondContact) && alreadySentCalendlyMsg && !alreadySentNicheQuestion) {
    bookingContext += `[OPENING SEQUENCE \u2014 SEND NICHE QUESTION]: You already sent the Calendly booking link as the first message. Your reply MUST be: "Its Nyra rose here from vidmox would love to help you with your videos. Can i know around which niche you are looking to create content?" Do NOT send the Calendly link again. Just send this short niche question.`;
  } else if (alreadySentNicheQuestion && assistantMsgCount <= 4) {
    bookingContext += `[CLIENT IS REPLYING TO YOUR NICHE QUESTION / ASKING QUESTIONS]: The client has received your welcome message (CSO Calendly link) and niche intro question. They are now telling you about their videos or asking a question. 1. If they told you their niche or video type (e.g. fitness, real estate, YouTube long-form, Reels/Shorts, podcasts, coaching), praise and acknowledge their niche warmly! Explain how Vidmox helps creators/brands in that exact space with dedicated editor + PM + 24h turnaround. 2. Recommend the matching package (Growth Package $330 for 30 short-form reels/shorts, Content Engine $630 for 4 Long-Form + 30 Shorts, Scale Package $630 for 60 shorts or 6-8 long-form videos, Advance Package $1,060 for agencies \u2014 note that our packages are flat packages, NOT monthly, and budget is negotiable). 3. If they asked any specific questions (pricing, portfolio, trial, workflow, turnaround), answer them directly and clearly! 4. Invite them to schedule a quick 15-minute call with our CSO via the Calendly link (https://calendly.com/armaan-gineus/30min) or by sharing their preferred day/time and email right in chat.`;
  }
  if (phoneTz) {
    bookingContext += `[CLIENT PHONE TIMEZONE DETECTED: ${phoneTz.label} (${phoneTz.country})]. `;
  }
  if (existing) {
    if (existing.followup_type === "rejected" || existing.status === "not_interested" || existing.status === "fake_lead") {
      bookingContext += `[LEAD STATUS: REJECTED / NOT INTERESTED]. Client is marked as REJECTED / NOT INTERESTED. Strictly DO NOT send sales pitches, promos, or follow-ups. Keep reply polite, brief, and respectful without trying to sell.`;
    } else if (existing.followup_type === "on_hold") {
      bookingContext += `[LEAD STATUS: ON HOLD]. Client is currently on hold. Be warm, friendly, and helpful. Do not pressure them to book right away.`;
    } else if (existing.followup_type === "not_attended" || existing.status === "not_attended") {
      bookingContext += `[LEAD STATUS: MISSED CALL / NOT ATTENDED]. Client missed our scheduled call earlier (${existing.scheduled_at || "previously"}). Follow up gently and warmly offering to reschedule at their convenience.`;
    } else if (existing.followup_type === "buy_soon" || existing.status === "buy_soon") {
      bookingContext += `[LEAD STATUS: BUYING IN FEW DAYS / CONSIDERING]. Client is considering purchasing soon. Check in warmly on their decision timeline and answer any lingering questions without being pushy.`;
    } else if (existing.followup_type === "nurture") {
      bookingContext += `[LEAD STATUS: NURTURE]. Client wants to see more work. Share our portfolio (https://vidmox.pages.dev/portfolio) and provide helpful creative advice.`;
    } else if (existing.status === "booked" || existing.status === "confirmed") {
      bookingContext += `[LEAD STATUS: CALL SCHEDULED FOR ${existing.scheduled_at}]. The discovery call is already scheduled. Reconfirm and answer any preliminary questions.`;
    } else if (existing.status === "completed") {
      bookingContext += `[LEAD STATUS: CALL COMPLETED / CLIENT ONBOARDED]. The call took place. If they need to submit project footage, guide them to our intake form: https://vidmox.pages.dev/intake.`;
    }
  }
  const lowerContent = c.userContent.toLowerCase();
  const asksForBookingLink = lowerContent.includes("link") && (lowerContent.includes("call") || lowerContent.includes("book") || lowerContent.includes("meet") || lowerContent.includes("schedule") || lowerContent.includes("send")) || lowerContent.includes("calendly") || lowerContent.includes("where can i book") || lowerContent.includes("where to book");
  if (asksForBookingLink) {
    bookingContext += (bookingContext ? " " : "") + `The client is asking for the call booking link. Share the official booking link immediately: https://calendly.com/armaan-gineus/30min, and ask for their email and website so our sales team can review their content before the call.`;
  }
  const bookingInfo = extractBookingDetails(c.userContent, history);
  const computedName = bookingInfo.clientName || (c.chatName && c.chatName !== "Dashboard" ? c.chatName : null) || (c.senderPhone ? `+${c.senderPhone}` : null) || (bookingInfo.email ? bookingInfo.email.split("@")[0] : "New Lead");
  const computedPhone = bookingInfo.phone || c.senderPhone || null;
  const lastAssistantMsg = [...history].reverse().find((m) => m.role === "assistant")?.content?.toLowerCase() || "";
  const assistantJustAskedForCallTime = /\b(what day and time|what time works|schedule a quick|15-minute call|10-minute call|10–15 minute call)\b/i.test(lastAssistantMsg);
  const isBookingCallIntent = Boolean(bookingInfo.email) || existing?.status === "booked" && Boolean(bookingInfo.timezone) || Boolean(bookingInfo.time) && !bookingInfo.isClientChoiceFollowup && (lowerContent.includes("call") || lowerContent.includes("meet") || lowerContent.includes("book") || lowerContent.includes("schedule") || lowerContent.includes("slot") || lowerContent.includes("free") || lowerContent.includes("available") || lowerContent.includes("today") || lowerContent.includes("tomorrow") || Boolean(existing?.email) || assistantJustAskedForCallTime || existing?.status === "booked" || existing?.status === "confirmed");
  if (!c.isGroup) {
    try {
      if (isBookingCallIntent || bookingInfo.isRescheduleRequest) {
        const wasAlreadyBooked = Boolean(existing && (existing.status === "booked" || existing.status === "confirmed"));
        const useExplicitTz = Boolean(bookingInfo.timezone);
        const effTz = useExplicitTz ? bookingInfo.timezone : phoneTz?.code || existing?.timezone || "BD";
        const tzDisplayName = useExplicitTz ? bookingInfo.timezone : phoneTz ? phoneTz.label : existing?.timezone || "Bangladesh Time (BD, GMT+6)";
        const rawTimePhrase = bookingInfo.time || existing?.scheduled_at || null;
        const parsedCallMs = rawTimePhrase ? parseScheduledTimeToMs(rawTimePhrase, effTz, nowMs, computedPhone || c.chatId) : existing?.call_time_ms || null;
        const formattedScheduledAt = parsedCallMs ? formatTimeInTimezone(parsedCallMs, effTz, computedPhone || c.chatId, nowMs) : rawTimePhrase;
        let reminderAt = null;
        if (parsedCallMs) {
          const thirtyMinBefore = parsedCallMs - 30 * 60 * 1e3;
          if (thirtyMinBefore > nowMs) {
            reminderAt = thirtyMinBefore;
          } else if (parsedCallMs > nowMs) {
            reminderAt = nowMs + 1e4;
          } else {
            reminderAt = null;
          }
        }
        const effEmail = bookingInfo.email || existing?.email || null;
        const hasBooked = Boolean(formattedScheduledAt);
        if (existing) {
          const timeOrTzChanged = Boolean(
            bookingInfo.time && formattedScheduledAt !== existing.scheduled_at || useExplicitTz && bookingInfo.timezone !== existing.timezone
          );
          const saved = await updateBooking(env, existing.id, {
            client_name: bookingInfo.clientName || (existing.client_name === "New Lead" || existing.client_name === "Dashboard Lead" ? computedName : existing.client_name),
            phone: computedPhone || existing.phone,
            email: effEmail,
            scheduled_at: formattedScheduledAt,
            call_time_ms: parsedCallMs,
            timezone: effTz,
            company_or_website: bookingInfo.companyOrWebsite || existing.company_or_website,
            requirements: bookingInfo.requirements !== "Video Editing Consultation" ? bookingInfo.requirements : existing.requirements,
            status: hasBooked ? "booked" : existing.status,
            followup_type: hasBooked ? "call_reminder" : existing.followup_type,
            next_followup_at: hasBooked ? reminderAt : nowMs + 2 * 3600 * 1e3,
            followup_interval_hours: hasBooked ? 0 : 2,
            last_client_reply_at: nowMs
          });
          await syncBookingToTodo(env, saved, nowMs);
          if (wasAlreadyBooked && timeOrTzChanged) {
            bookingContext = `The client updated their call time/timezone to "${formattedScheduledAt}" (${tzDisplayName}). Confirm warmly that you have updated their booked call to ${formattedScheduledAt} and will send a reminder 30 minutes before the meeting. NEVER say "CRM", "app", or "database".`;
          } else if (effEmail && formattedScheduledAt) {
            const tzConfirmNote = phoneTz && !useExplicitTz ? ` Explicitly tell the client: "I've set your call for ${formattedScheduledAt} (${phoneTz.label}, based on your number) \u2014 please let me know if that timezone works for you, or if you prefer another time/timezone!"` : "";
            bookingContext = `The client has provided their name (${computedName}), email (${effEmail}), and meeting time (${formattedScheduledAt}). Confirm naturally that their call is booked for ${formattedScheduledAt}, our sales manager will send the calendar invite to ${effEmail}, and you'll send a reminder 30 minutes before the meeting.${tzConfirmNote}`;
          } else if (formattedScheduledAt && !effEmail) {
            const tzConfirmNote = phoneTz && !useExplicitTz ? ` Mention that you set it for ${formattedScheduledAt} (${phoneTz.label}, based on their number) and ask them to let you know if they prefer another time/timezone.` : "";
            bookingContext = `The client mentioned a preferred call time (${formattedScheduledAt}), which is now booked with a 30-minute reminder.${tzConfirmNote} Ask warmly for their best email address so our manager can send the calendar invite.`;
          } else if (effEmail && !formattedScheduledAt) {
            bookingContext = `The client shared their email (${effEmail}), but hasn't given a preferred day/time yet. Acknowledge the email and ask what day and time works best for a quick 15-minute call${phoneTz ? ` (in their ${phoneTz.label} timezone)` : ""}.`;
          }
        } else {
          const saved = await createBooking(env, {
            chat_id: c.chatId,
            client_name: computedName,
            phone: computedPhone,
            email: effEmail,
            scheduled_at: formattedScheduledAt,
            call_time_ms: parsedCallMs,
            timezone: effTz,
            company_or_website: bookingInfo.companyOrWebsite,
            requirements: bookingInfo.requirements,
            status: hasBooked ? "booked" : "lead",
            followup_type: hasBooked ? "call_reminder" : "auto_day1",
            next_followup_at: hasBooked ? reminderAt : nowMs + 2 * 3600 * 1e3,
            followup_interval_hours: hasBooked ? 0 : 2,
            last_client_reply_at: nowMs,
            source: c.source
          });
          await syncBookingToTodo(env, saved, nowMs);
          if (effEmail && formattedScheduledAt) {
            const tzConfirmNote = phoneTz && !useExplicitTz ? ` Explicitly tell the client: "I've set your call for ${formattedScheduledAt} (${phoneTz.label}, based on your number) \u2014 please let me know if that timezone works for you, or if you prefer another time/timezone!"` : "";
            bookingContext = `The client provided their name (${computedName}), email (${effEmail}), and preferred time (${formattedScheduledAt}). Confirm naturally that you've booked their call for ${formattedScheduledAt} and noted ${effEmail}, and you'll remind them 30 minutes before the meeting.${tzConfirmNote}`;
          } else if (formattedScheduledAt && !effEmail) {
            const tzConfirmNote = phoneTz && !useExplicitTz ? ` Explicitly mention that you set it for ${formattedScheduledAt} (${phoneTz.label}, based on their number) and ask them to let you know if they prefer another time/timezone.` : "";
            bookingContext = `The client mentioned a preferred time (${formattedScheduledAt}).${tzConfirmNote} Ask what email address our manager should send the calendar invite to.`;
          } else if (effEmail && !formattedScheduledAt) {
            bookingContext = `The client provided their email (${effEmail}), but hasn't mentioned a time. Acknowledge their email and ask what day and time works best for a quick 15-minute call${phoneTz ? ` (in their ${phoneTz.label} timezone)` : ""}.`;
          }
        }
      } else if (bookingInfo.isClientChoiceFollowup && bookingInfo.time) {
        const isHourlyRelative = /(?:in|after|\+)?\s*\d+(?:\.\d+)?\s*(?:hour|hr|minute|min|day|week)s?(?:\s+later)?\b/i.test(bookingInfo.time) && !/\b(?:am|pm)\b/i.test(bookingInfo.time);
        const effTz = bookingInfo.timezone || phoneTz?.code || existing?.timezone || "BD";
        const targetFollowupMs = parseScheduledTimeToMs(bookingInfo.time, effTz, nowMs, computedPhone || c.chatId) || nowMs + 2 * 3600 * 1e3;
        const formattedClientTime = formatTimeInTimezone(targetFollowupMs, effTz, computedPhone || c.chatId, nowMs);
        const formattedLocalBdtTime = formatTimeInTimezone(targetFollowupMs, "BD", null, nowMs);
        const scheduledAtLabel = isHourlyRelative ? `Follow-up: ${bookingInfo.time.trim()} (${formattedLocalBdtTime})` : effTz.toUpperCase() !== "BD" && effTz.toUpperCase() !== "BDT" ? `Follow-up: ${formattedClientTime} (Local: ${formattedLocalBdtTime})` : `Follow-up: ${formattedLocalBdtTime}`;
        const nextStatus = bookingInfo.inferredStatus || (existing?.status && existing.status !== "fake_lead" && existing.status !== "booked" && existing.status !== "confirmed" ? existing.status : "lead");
        if (existing) {
          const saved = await updateBooking(env, existing.id, {
            client_name: bookingInfo.clientName || existing.client_name,
            phone: computedPhone || existing.phone,
            email: bookingInfo.email || existing.email,
            scheduled_at: scheduledAtLabel,
            call_time_ms: null,
            timezone: effTz,
            status: nextStatus,
            followup_type: "client_date",
            next_followup_at: targetFollowupMs,
            followup_interval_hours: Math.max(0.1, Math.round((targetFollowupMs - nowMs) / (3600 * 1e3) * 10) / 10),
            last_client_reply_at: nowMs
          });
          await syncBookingToTodo(env, saved, nowMs);
        } else {
          const saved = await createBooking(env, {
            chat_id: c.chatId,
            client_name: computedName,
            phone: computedPhone,
            email: bookingInfo.email,
            scheduled_at: scheduledAtLabel,
            call_time_ms: null,
            timezone: effTz,
            company_or_website: bookingInfo.companyOrWebsite,
            requirements: bookingInfo.requirements,
            status: nextStatus,
            followup_type: "client_date",
            next_followup_at: targetFollowupMs,
            followup_interval_hours: Math.max(0.1, Math.round((targetFollowupMs - nowMs) / (3600 * 1e3) * 10) / 10),
            last_client_reply_at: nowMs,
            source: c.source
          });
          await syncBookingToTodo(env, saved, nowMs);
        }
        bookingContext = isHourlyRelative ? `The client asked you to message/knock them "${bookingInfo.time.trim()}". Respect their schedule warmly, confirm naturally that you'll reach back out in ${bookingInfo.time.trim()}, and don't push for an immediate call right now.` : `The client mentioned they will be free or asked you to knock/message them around "${formattedClientTime}"${phoneTz ? ` (${phoneTz.label})` : ""}. Respect their schedule warmly, confirm that you'll check back in with them at ${formattedClientTime}, and don't push for an immediate call right now.`;
      } else {
        const isConfirmingBookedCall = existing?.status === "booked" && /\b(yes|yeah|yep|ok|okay|sure|sounds good|works for me|confirmed|confirm|perfect|great|see you|book this time)\b/i.test(lowerContent);
        if (existing) {
          const nextStatus = bookingInfo.inferredStatus || (isConfirmingBookedCall ? "confirmed" : existing.status === "fake_lead" ? "lead" : existing.status);
          const isBooked = nextStatus === "booked" || nextStatus === "confirmed";
          const isStopped = bookingInfo.inferredFollowupType === "rejected" || nextStatus === "not_interested" || existing.followup_type === "rejected";
          let nextFollowupType = existing.followup_type;
          let nextFollowupAt = existing.next_followup_at;
          let nextInterval = existing.followup_interval_hours ?? 3.5;
          if (isStopped) {
            nextFollowupType = "rejected";
            nextFollowupAt = null;
            nextInterval = 0;
          } else if (bookingInfo.inferredFollowupType) {
            nextFollowupType = bookingInfo.inferredFollowupType;
            nextInterval = bookingInfo.inferredFollowupType === "on_hold" ? 48 : 24;
            nextFollowupAt = nowMs + nextInterval * 3600 * 1e3;
          } else if (isBooked) {
            nextFollowupType = "call_reminder";
            nextFollowupAt = existing.next_followup_at;
            nextInterval = 0;
          } else if (existing.followup_type === "on_hold" || existing.followup_type === "nurture") {
            nextFollowupType = existing.followup_type;
            nextInterval = existing.followup_interval_hours || 48;
            nextFollowupAt = nowMs + nextInterval * 3600 * 1e3;
          } else if (existing.followup_type === "buy_soon" || nextStatus === "buy_soon" || existing.followup_type === "not_attended" || nextStatus === "not_attended") {
            nextFollowupType = nextStatus === "not_attended" ? "not_attended" : "buy_soon";
            nextInterval = existing.followup_interval_hours || 24;
            nextFollowupAt = nowMs + nextInterval * 3600 * 1e3;
          } else {
            nextFollowupType = "auto";
            nextFollowupAt = nowMs + 2 * 3600 * 1e3;
            nextInterval = 2;
          }
          const saved = await updateBooking(env, existing.id, {
            client_name: bookingInfo.clientName || (existing.client_name === "New Lead" ? computedName : existing.client_name),
            phone: computedPhone || existing.phone,
            timezone: existing.timezone || phoneTz?.code || "BD",
            company_or_website: bookingInfo.companyOrWebsite || existing.company_or_website,
            requirements: bookingInfo.requirements !== "Video Editing Consultation" ? bookingInfo.requirements : existing.requirements,
            status: nextStatus,
            last_client_reply_at: nowMs,
            followup_count: 0,
            followup_type: nextFollowupType,
            next_followup_at: nextFollowupAt,
            followup_interval_hours: nextInterval
          });
          await syncBookingToTodo(env, saved, nowMs);
        } else if (c.chatId !== "dashboard") {
          const nextStatus = bookingInfo.inferredStatus || "lead";
          const isStopped = bookingInfo.inferredFollowupType === "rejected" || nextStatus === "not_interested";
          const nextFollowupType = isStopped ? "rejected" : bookingInfo.inferredFollowupType || "auto";
          const nextInterval = isStopped ? 0 : bookingInfo.inferredFollowupType ? 24 : 2;
          const saved = await createBooking(env, {
            chat_id: c.chatId,
            client_name: computedName,
            phone: computedPhone,
            email: null,
            scheduled_at: null,
            timezone: bookingInfo.timezone || phoneTz?.code || "BD",
            company_or_website: bookingInfo.companyOrWebsite,
            requirements: bookingInfo.requirements,
            status: nextStatus,
            followup_type: nextFollowupType,
            next_followup_at: isStopped ? null : nowMs + nextInterval * 3600 * 1e3,
            followup_interval_hours: nextInterval,
            last_client_reply_at: nowMs,
            source: c.source
          });
          await syncBookingToTodo(env, saved, nowMs);
        }
      }
    } catch (err) {
      console.warn("Failed updating lead / follow-up timer:", err);
    }
  }
  if (c.source === "whatsapp" && isInstantReplyPaused(s, c.chatId, c.senderPhone)) {
    return { action: "ignore", reason: "instant-reply-paused (follow-ups active)" };
  }
  const memorySummary = analyzeConversationMemory({
    userContent: c.userContent,
    history,
    existing,
    bookingInfo,
    phoneTz,
    computedName
  });
  const messages = [
    {
      role: "system",
      content: buildSystemPrompt(s, {
        isGroup: c.isGroup,
        chatName: c.chatName,
        now: /* @__PURE__ */ new Date(),
        guidelines,
        notes: notesText,
        todos: todosText,
        bookingContext,
        memorySummary
      })
    },
    ...history.map((h) => ({
      role: h.role,
      content: c.isGroup && h.role === "user" && h.sender_name ? `${h.sender_name}: ${h.content}` : h.content
    })),
    { role: "user", content: c.userContent }
  ];
  const quota = await getDailyNeuronStatus(env).catch(() => null);
  if (s.autoStopAtFreeLimit !== false && quota?.limitReached) {
    if (c.source === "dashboard") {
      return {
        action: "reply",
        reply: "\u23F8\uFE0F Daily 10,000 Free Neurons limit reached for today \u2014 AI is automatically paused to avoid overage charges and will auto-resume tomorrow at 00:00 UTC (6:00 AM BD).",
        model: "system:quota-paused",
        neurons: 0
      };
    }
    return { action: "ignore", reason: "daily-10k-neuron-limit-reached (auto-resumes next UTC day)" };
  }
  try {
    const out = await getProvider(s.provider).generate(env, {
      model: s.model,
      messages,
      maxTokens: s.maxReplyTokens,
      temperature: s.temperature
    });
    const cleanedReply = cleanWhatsAppReply(out.text);
    await Promise.all([
      insertMessage(env, {
        id: `ai:${crypto.randomUUID()}`,
        chat_id: c.chatId,
        role: "assistant",
        sender: null,
        sender_name: "Nyra Rose",
        content: cleanedReply,
        source: c.source,
        model: out.model,
        neurons: out.neurons ?? null,
        created_at: Date.now()
      }),
      addUsage(env, out.neurons)
    ]);
    return { action: "reply", reply: cleanedReply, model: out.model, neurons: out.neurons };
  } catch (err) {
    if (err instanceof NeuronQuotaExceededError) {
      if (c.source === "dashboard") {
        return {
          action: "reply",
          reply: "\u23F8\uFE0F Daily 10,000 Free Neurons limit reached for today \u2014 AI is automatically paused and will auto-resume tomorrow at 00:00 UTC (6:00 AM BD).",
          model: "system:quota-paused",
          neurons: 0
        };
      }
      return { action: "ignore", reason: "daily-10k-neuron-limit-reached (auto-resumes next UTC day)" };
    }
    console.error("AI generation failed", { model: s.model, error: String(err) });
    return { action: "reply", reply: "Sorry about that, my connection had a quick hiccup. Could you send that once more?" };
  }
}

// src/index.ts
var SESSION_KEY = "whatsapp/session.bin";
var SESSION_KV_KEY = "whatsapp_session_b64";
var GATEWAY_OFFLINE_AFTER_MS = 18e4;
var index_default = {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith("/gw/")) return await gatewayRoutes(request, env, url);
      if (url.pathname.startsWith("/api/")) return await dashboardRoutes(request, env, url);
      return env.ASSETS.fetch(request);
    } catch (err) {
      console.error("Unhandled error", { path: url.pathname, error: String(err), stack: err?.stack });
      return json({ error: "Internal error" }, 500);
    }
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(processDueFollowups(env));
  }
};
async function gatewayRoutes(request, env, url) {
  if (!await checkSecret(request, env.GATEWAY_TOKEN)) return json({ error: "Unauthorized" }, 401);
  const route = `${request.method} ${url.pathname}`;
  switch (route) {
    case "POST /gw/message": {
      const m = await request.json();
      if (!m?.id || !m?.chatId || typeof m.text !== "string") return json({ error: "Invalid message" }, 400);
      return json(await handleIncoming(env, m));
    }
    case "POST /gw/status": {
      const body = await request.json();
      const prev = await kvGet(env, "gateway");
      const now = Date.now();
      const anotherInstanceActive = prev && prev.state === "open" && now - prev.at < 45e3 && prev.instanceId && body.instanceId && prev.instanceId !== body.instanceId;
      if (anotherInstanceActive && body.state !== "open") {
        return json({ ok: true, standby: true, activeInstanceId: prev.instanceId, command: null, outbound: [] });
      }
      const next = {
        state: body.state,
        qr: body.state === "qr" ? body.qr ?? prev?.qr ?? null : null,
        me: body.me ?? prev?.me ?? null,
        detail: body.detail ?? null,
        instanceId: body.instanceId ?? prev?.instanceId ?? null,
        at: now
      };
      await kvSet(env, "gateway", next);
      const command = await kvGet(env, "gateway_command");
      if (command) await kvDelete(env, "gateway_command");
      let outbound = [];
      if (body.state === "open") {
        const [dueItems, manualQueue] = await Promise.all([
          processDueFollowups(env).catch(() => []),
          kvGet(env, "gateway_outbound_queue").catch(() => null)
        ]);
        if (dueItems.length > 0) outbound.push(...dueItems);
        if (manualQueue && manualQueue.length > 0) {
          const chunk = manualQueue.slice(0, 25);
          const remainder = manualQueue.slice(25);
          outbound.push(...chunk);
          if (remainder.length > 0) {
            await kvSet(env, "gateway_outbound_queue", remainder).catch(() => {
            });
          } else {
            await kvDelete(env, "gateway_outbound_queue").catch(() => {
            });
          }
        }
      }
      return json({ ok: true, command: command?.cmd ?? null, outbound });
    }
    case "GET /gw/session": {
      const obj = await env.BUCKET.get(SESSION_KEY).catch(() => null);
      if (obj) {
        return new Response(obj.body, { headers: { "content-type": "application/octet-stream" } });
      }
      const b64 = await kvGet(env, SESSION_KV_KEY).catch(() => null);
      if (b64) {
        const binary = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        return new Response(binary, { headers: { "content-type": "application/octet-stream" } });
      }
      return new Response(null, { status: 404 });
    }
    case "PUT /gw/session": {
      const buf = await request.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binaryStr = "";
      for (let i = 0; i < bytes.byteLength; i++) {
        binaryStr += String.fromCharCode(bytes[i]);
      }
      const b64 = btoa(binaryStr);
      await Promise.all([
        env.BUCKET.put(SESSION_KEY, buf).catch(() => {
        }),
        kvSet(env, SESSION_KV_KEY, b64).catch(() => {
        })
      ]);
      return json({ ok: true });
    }
    case "DELETE /gw/session": {
      await Promise.all([
        env.BUCKET.delete(SESSION_KEY).catch(() => {
        }),
        kvDelete(env, SESSION_KV_KEY).catch(() => {
        })
      ]);
      return json({ ok: true });
    }
  }
  return json({ error: "Not found" }, 404);
}
async function dashboardRoutes(request, env, url) {
  const role = await getAuthRole(request, env);
  if (!role) return json({ error: "Unauthorized" }, 401);
  const route = `${request.method} ${url.pathname}`;
  switch (route) {
    case "GET /api/overview": {
      const [settings, gateway, usage] = await Promise.all([
        getSettings(env),
        kvGet(env, "gateway"),
        getLiveNeuronUsage(env)
      ]);
      const online = !!gateway && Date.now() - gateway.at < GATEWAY_OFFLINE_AFTER_MS;
      if (role === "client") {
        const clientSettings = {
          enabled: settings.enabled,
          autoStopAtFreeLimit: settings.autoStopAtFreeLimit,
          instantReplyPaused: settings.instantReplyPaused,
          pausedInstantChats: settings.pausedInstantChats,
          provider: "workers-ai",
          model: settings.publicModelName || "Nyra Rose Intelligence \u{1F339}",
          modelLabel: settings.publicModelName || "Nyra Rose Intelligence \u{1F339}",
          publicModelName: settings.publicModelName,
          clientPassword: settings.clientPassword || "rose2026",
          replyMode: settings.replyMode,
          allowlist: settings.allowlist,
          groupsEnabled: settings.groupsEnabled,
          triggerWords: settings.triggerWords,
          historyLimit: settings.historyLimit,
          maxReplyTokens: settings.maxReplyTokens,
          temperature: settings.temperature,
          ownerName: settings.ownerName,
          extraInstructions: settings.extraInstructions
        };
        return json({
          name: "Nyra Rose",
          symbol: "\u{1F339}",
          role: "client",
          settings: clientSettings,
          models: [],
          gateway: gateway ? { ...gateway, online } : { state: "never_connected", online: false },
          usage: {
            isLive: false,
            accountWide: false,
            freePerDay: 0,
            limitReached: Boolean(settings.autoStopAtFreeLimit !== false && usage.limitReached),
            resetsAtMs: usage.resetsAtMs,
            today: {
              day: usage.today?.day || (/* @__PURE__ */ new Date()).toISOString().slice(0, 10),
              neurons: 0,
              requests: usage.today?.requests || 0
            },
            recent: []
          }
        });
      }
      const activeModel = MODELS.find((m) => m.id === settings.model);
      return json({
        name: "Nyra Rose",
        symbol: "\u{1F339}",
        role: "admin",
        settings: {
          ...settings,
          modelLabel: activeModel ? activeModel.label.split("\u2014")[0].trim() : settings.model
        },
        models: MODELS,
        gateway: gateway ? { ...gateway, online } : { state: "never_connected", online: false },
        usage
      });
    }
    case "PUT /api/settings": {
      const patch = await request.json();
      if (role === "client") {
        delete patch.model;
        delete patch.provider;
        delete patch.publicModelName;
        if (typeof patch.clientPassword === "string" && patch.clientPassword.trim().length >= 4) {
          patch.clientPassword = patch.clientPassword.trim();
        } else {
          delete patch.clientPassword;
        }
      }
      const saved = await saveSettings(env, patch);
      if (role === "client") {
        return json({
          settings: {
            ...saved,
            model: saved.publicModelName || "Nyra Rose Intelligence \u{1F339}",
            modelLabel: saved.publicModelName || "Nyra Rose Intelligence \u{1F339}",
            clientPassword: saved.clientPassword || "rose2026"
          }
        });
      }
      const activeModel = MODELS.find((m) => m.id === saved.model);
      return json({
        settings: {
          ...saved,
          modelLabel: activeModel ? activeModel.label.split("\u2014")[0].trim() : saved.model
        }
      });
    }
    case "POST /api/chat": {
      const { text } = await request.json();
      if (!text?.trim()) return json({ error: "Empty message" }, 400);
      const res = await handleDashboardChat(env, text.trim().slice(0, 4e3));
      if (role === "client" && "neurons" in res) {
        delete res.neurons;
        delete res.model;
      }
      return json(res);
    }
    case "GET /api/chats": {
      const { results } = await env.DB.prepare(
        `SELECT c.chat_id, c.name, c.is_group, c.muted, c.last_at,
                (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.chat_id) AS message_count
         FROM chats c ORDER BY c.last_at DESC LIMIT 10000`
      ).all();
      return json({ chats: results });
    }
    case "GET /api/messages": {
      const chat = url.searchParams.get("chat");
      if (!chat) return json({ error: "chat is required" }, 400);
      const { results } = await env.DB.prepare(
        "SELECT * FROM (SELECT * FROM messages WHERE chat_id = ? ORDER BY created_at DESC LIMIT 200) ORDER BY created_at ASC"
      ).bind(chat).all();
      if (role === "client") {
        for (const row of results) {
          delete row.neurons;
          delete row.model;
        }
      }
      return json({ messages: results });
    }
    case "DELETE /api/messages": {
      const chat = url.searchParams.get("chat");
      if (!chat) return json({ error: "chat is required" }, 400);
      await env.DB.prepare("DELETE FROM messages WHERE chat_id = ?").bind(chat).run();
      return json({ ok: true });
    }
    case "PATCH /api/chats": {
      const { chat, muted } = await request.json();
      if (!chat) return json({ error: "chat is required" }, 400);
      await env.DB.prepare("UPDATE chats SET muted = ? WHERE chat_id = ?").bind(muted ? 1 : 0, chat).run();
      return json({ ok: true });
    }
    case "POST /api/gateway/start": {
      if (!env.GITHUB_PAT) {
        return json({ error: "GITHUB_PAT secret is not configured" }, 400);
      }
      const repo = env.GITHUB_REPO || "joyakter414-ship-it/nyra-rose";
      try {
        const ghRes = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/gateway.yml/dispatches`, {
          method: "POST",
          headers: {
            "Authorization": `token ${env.GITHUB_PAT}`,
            "Accept": "application/vnd.github.v3+json",
            "User-Agent": "Nyra-Rose-Brain"
          },
          body: JSON.stringify({ ref: "main" })
        });
        if (!ghRes.ok) {
          const errText = await ghRes.text();
          return json({ error: `GitHub API error: ${ghRes.status} ${errText}` }, 500);
        }
        return json({ ok: true, message: "Nyra Rose cloud runner dispatched! Connecting within 30-45 seconds." });
      } catch (err) {
        return json({ error: `Failed to dispatch runner: ${String(err)}` }, 500);
      }
    }
    case "POST /api/gateway/logout":
    case "POST /api/session/reset": {
      await Promise.all([
        env.BUCKET.delete(SESSION_KEY).catch(() => {
        }),
        kvDelete(env, SESSION_KV_KEY).catch(() => {
        })
      ]);
      await kvSet(env, "gateway", {
        state: "logged_out",
        qr: null,
        me: null,
        detail: "WhatsApp unlinked by user. Scan new QR code to connect.",
        at: Date.now()
      });
      await kvSet(env, "gateway_command", { cmd: "logout" });
      return json({
        ok: true,
        note: "WhatsApp unlinked and session cleared! A fresh QR code will appear."
      });
    }
    case "GET /api/rules": {
      return json({ rules: await getRules(env) });
    }
    case "POST /api/rules": {
      const body = await request.json();
      if (!body?.triggers?.trim() || !body?.response?.trim()) return json({ error: "Triggers and response are required" }, 400);
      const rule = await createRule(env, body);
      return json({ rule });
    }
    case "PATCH /api/rules": {
      const body = await request.json();
      if (!body?.id) return json({ error: "id is required" }, 400);
      const rule = await updateRule(env, body.id, {
        enabled: body.enabled,
        triggers: body.triggers,
        response: body.response,
        type: body.type
      });
      return json({ rule });
    }
    case "DELETE /api/rules": {
      const id = url.searchParams.get("id");
      if (!id) return json({ error: "id is required" }, 400);
      await deleteRule(env, id);
      return json({ ok: true });
    }
    case "GET /api/notes": {
      const chat = url.searchParams.get("chat") || void 0;
      return json({ notes: await getNotes(env, chat) });
    }
    case "POST /api/notes": {
      const body = await request.json();
      if (!body?.content?.trim()) return json({ error: "Note content required" }, 400);
      const note = await createNote(env, body.chatId || "dashboard", body.content, body.title, body.tags);
      return json({ note });
    }
    case "DELETE /api/notes": {
      const id = url.searchParams.get("id");
      if (!id) return json({ error: "id is required" }, 400);
      await deleteNote(env, id);
      return json({ ok: true });
    }
    case "GET /api/todos": {
      const chat = url.searchParams.get("chat") || void 0;
      const now = Date.now();
      const [allBookings, initialTodos] = await Promise.all([
        getBookings(env).catch(() => []),
        getTodos(env, chat)
      ]);
      const todoByBookingId = /* @__PURE__ */ new Map();
      for (const t of initialTodos) {
        if (t.booking_id && !todoByBookingId.has(t.booking_id)) {
          todoByBookingId.set(t.booking_id, t);
        }
      }
      const toSync = allBookings.filter((b) => {
        if (!b.timezone) {
          b.timezone = detectTimezoneFromPhone(b.phone || b.chat_id)?.code || "BD";
        }
        if (chat) return false;
        const isStopped = !b.next_followup_at || b.followup_type === "rejected" || b.status === "not_interested" || b.status === "fake_lead" || b.status === "completed" || b.status === "cancelled";
        const existing = todoByBookingId.get(b.id);
        return isStopped ? Boolean(existing && existing.completed === 0) : !existing || existing.completed !== 0 || Math.abs((existing.scheduled_at_ms || 0) - b.next_followup_at) > 6e4;
      });
      if (toSync.length > 0) {
        await Promise.all(toSync.slice(0, 20).map((b) => syncBookingToTodo(env, b, now)));
        const todos = await getTodos(env, chat);
        return json({ todos, bookings: allBookings });
      }
      return json({ todos: initialTodos, bookings: allBookings });
    }
    case "POST /api/todos": {
      const body = await request.json();
      const now = Date.now();
      const cleanPhone = (body.phone || "").replace(/[^0-9]/g, "") || null;
      const effTz = body.timezone || detectTimezoneFromPhone(cleanPhone || body.chatId)?.code || "BD";
      let targetMs = null;
      if (typeof body.scheduledAtMs === "number" && body.scheduledAtMs > 0) {
        targetMs = body.scheduledAtMs;
      } else if (typeof body.scheduledAtMs === "string" && body.scheduledAtMs.trim()) {
        targetMs = parseScheduledTimeToMs(body.scheduledAtMs, effTz, now, cleanPhone || body.chatId) ?? (Number.isNaN(Date.parse(body.scheduledAtMs)) ? null : Date.parse(body.scheduledAtMs));
      }
      if (!targetMs && body.delayHours && body.delayHours > 0) {
        targetMs = Math.round(now + body.delayHours * 3600 * 1e3);
      }
      if (!targetMs && (body.timePhrase || body.dueDate)) {
        targetMs = parseScheduledTimeToMs(body.timePhrase || body.dueDate, effTz, now, cleanPhone || body.chatId);
      }
      const formattedDue = targetMs ? formatTimeInTimezone(targetMs, effTz, cleanPhone || body.chatId, now) : body.dueDate || body.timePhrase || null;
      let linkedBooking = null;
      if (body.bookingId) {
        linkedBooking = await env.DB.prepare("SELECT * FROM bookings WHERE id = ?").bind(body.bookingId).first();
      } else if (cleanPhone && cleanPhone.length >= 7) {
        linkedBooking = await env.DB.prepare(
          "SELECT * FROM bookings WHERE phone LIKE ? OR chat_id LIKE ? ORDER BY created_at DESC LIMIT 1"
        ).bind(`%${cleanPhone.slice(-8)}%`, `%${cleanPhone.slice(-8)}%`).first();
      }
      const clientLabel = body.clientName?.trim() || linkedBooking?.client_name || (cleanPhone ? `+${cleanPhone}` : null);
      const taskTitle = body.task?.trim() || (clientLabel ? `\u26A1 Follow up ${clientLabel}${formattedDue ? ` (${formattedDue})` : ""}` : "Scheduled AI Task");
      const defaultMsg = body.aiMessage?.trim() || (linkedBooking ? await generateSmartFollowupMessage(
        env,
        {
          ...linkedBooking,
          client_name: clientLabel || linkedBooking.client_name,
          scheduled_at: formattedDue || linkedBooking.scheduled_at
        },
        now
      ) : clientLabel ? `Hey ${clientLabel}! Just following up as promised to see if you had any questions about your video edits or if now is a good time to chat?` : null);
      if (linkedBooking && (targetMs || body.aiMessage)) {
        const updatedB = await updateBooking(env, linkedBooking.id, {
          client_name: clientLabel || linkedBooking.client_name,
          phone: cleanPhone || linkedBooking.phone,
          timezone: effTz,
          next_followup_at: targetMs ?? linkedBooking.next_followup_at,
          scheduled_at: formattedDue ? `Follow-up: ${formattedDue}` : linkedBooking.scheduled_at,
          followup_type: targetMs ? "client_date" : linkedBooking.followup_type,
          custom_followup_msg: body.aiMessage?.trim() || linkedBooking.custom_followup_msg || null
        });
        await syncBookingToTodo(env, updatedB, now);
        const syncedTodo = await env.DB.prepare("SELECT * FROM todos WHERE booking_id = ? ORDER BY created_at DESC LIMIT 1").bind(linkedBooking.id).first();
        if (syncedTodo && body.task?.trim()) {
          const finalTodo = await updateTodo(env, syncedTodo.id, { task: body.task.trim() });
          return json({ todo: finalTodo, booking: updatedB });
        }
        return json({ todo: syncedTodo, booking: updatedB });
      }
      const todo = await createTodo(
        env,
        body.chatId || (cleanPhone ? `${cleanPhone}@s.whatsapp.net` : "dashboard"),
        taskTitle,
        formattedDue,
        {
          client_name: clientLabel,
          phone: cleanPhone,
          scheduled_at_ms: targetMs,
          timezone: effTz,
          ai_message: defaultMsg,
          task_type: body.taskType || (cleanPhone || defaultMsg ? "ai_scheduled" : "general"),
          booking_id: linkedBooking?.id || null,
          auto_send: body.autoSend !== void 0 ? body.autoSend ? 1 : 0 : cleanPhone && defaultMsg ? 1 : 0
        }
      );
      return json({ todo });
    }
    case "PATCH /api/todos": {
      const body = await request.json();
      if (!body?.id) return json({ error: "id is required" }, 400);
      const existing = await env.DB.prepare("SELECT * FROM todos WHERE id = ?").bind(body.id).first();
      if (!existing) return json({ error: "Task not found" }, 404);
      const isSimpleToggle = body.completed !== void 0 && body.task === void 0 && body.dueDate === void 0 && body.scheduledAtMs === void 0 && body.timePhrase === void 0 && body.delayHours === void 0 && body.aiMessage === void 0 && body.clientName === void 0 && body.phone === void 0 && body.autoSend === void 0;
      if (isSimpleToggle) {
        const todo2 = await toggleTodo(env, body.id, body.completed);
        return json({ todo: todo2 });
      }
      const now = Date.now();
      const cleanPhone = body.phone !== void 0 ? (body.phone || "").replace(/[^0-9]/g, "") || null : existing.phone;
      const effTz = body.timezone || existing.timezone || detectTimezoneFromPhone(cleanPhone || existing.chat_id)?.code || "BD";
      let targetMs = void 0;
      if (body.scheduledAtMs === null || body.scheduledAtMs === "") {
        targetMs = null;
      } else if (typeof body.scheduledAtMs === "number" && body.scheduledAtMs > 0) {
        targetMs = body.scheduledAtMs;
      } else if (typeof body.scheduledAtMs === "string" && body.scheduledAtMs.trim()) {
        targetMs = parseScheduledTimeToMs(body.scheduledAtMs, effTz, now, cleanPhone || existing.chat_id) ?? (Number.isNaN(Date.parse(body.scheduledAtMs)) ? void 0 : Date.parse(body.scheduledAtMs));
      }
      if (targetMs === void 0 && body.delayHours && body.delayHours > 0) {
        targetMs = Math.round(now + body.delayHours * 3600 * 1e3);
      }
      if (targetMs === void 0 && body.timePhrase) {
        targetMs = parseScheduledTimeToMs(body.timePhrase, effTz, now, cleanPhone || existing.chat_id);
      }
      const finalMs = targetMs !== void 0 ? targetMs : existing.scheduled_at_ms;
      const formattedDue = targetMs !== void 0 && targetMs !== null ? formatTimeInTimezone(targetMs, effTz, cleanPhone || existing.chat_id, now) : body.dueDate !== void 0 && body.dueDate !== null ? body.dueDate : existing.due_date;
      let bookingId = existing.booking_id;
      if (!bookingId && cleanPhone && cleanPhone.length >= 7) {
        const foundB = await env.DB.prepare(
          "SELECT id FROM bookings WHERE phone LIKE ? OR chat_id LIKE ? ORDER BY created_at DESC LIMIT 1"
        ).bind(`%${cleanPhone.slice(-8)}%`, `%${cleanPhone.slice(-8)}%`).first();
        if (foundB) bookingId = foundB.id;
      }
      let updatedTaskTitle = body.task !== void 0 ? body.task : existing.task;
      if (formattedDue && existing.due_date && updatedTaskTitle === existing.task && updatedTaskTitle.includes(existing.due_date)) {
        updatedTaskTitle = updatedTaskTitle.replace(existing.due_date, formattedDue);
      }
      const patch = {
        task: updatedTaskTitle,
        completed: body.completed !== void 0 ? body.completed ? 1 : 0 : existing.completed,
        due_date: formattedDue,
        scheduled_at_ms: finalMs,
        timezone: effTz,
        client_name: body.clientName !== void 0 ? body.clientName : existing.client_name,
        phone: cleanPhone,
        ai_message: body.aiMessage !== void 0 ? body.aiMessage : existing.ai_message,
        task_type: body.taskType !== void 0 ? body.taskType : existing.task_type,
        booking_id: bookingId,
        auto_send: body.autoSend !== void 0 ? body.autoSend ? 1 : 0 : existing.auto_send
      };
      const todo = await updateTodo(env, body.id, patch);
      let updatedBooking = null;
      if (todo?.booking_id) {
        const bookingPatch = {};
        if (targetMs !== void 0) {
          bookingPatch.next_followup_at = targetMs;
          if (formattedDue) bookingPatch.scheduled_at = `Follow-up: ${formattedDue}`;
          if (patch.task_type === "call_reminder" && targetMs) {
            bookingPatch.call_time_ms = targetMs + 30 * 60 * 1e3;
            bookingPatch.followup_type = "call_reminder";
          } else if (patch.task_type === "client_date") {
            bookingPatch.followup_type = "client_date";
          } else if (targetMs) {
            bookingPatch.followup_type = "custom_timer";
          }
        }
        if (body.aiMessage !== void 0) {
          bookingPatch.custom_followup_msg = body.aiMessage?.trim() || null;
        }
        if (body.clientName !== void 0 && body.clientName) {
          bookingPatch.client_name = body.clientName.trim();
        }
        if (cleanPhone) {
          bookingPatch.phone = cleanPhone;
        }
        if (Object.keys(bookingPatch).length > 0) {
          updatedBooking = await updateBooking(env, todo.booking_id, bookingPatch);
        }
      }
      return json({ todo, booking: updatedBooking });
    }
    case "POST /api/todos/send": {
      const body = await request.json();
      if (!body?.id) return json({ error: "id is required" }, 400);
      const t = await env.DB.prepare("SELECT * FROM todos WHERE id = ?").bind(body.id).first();
      if (!t) return json({ error: "Task not found" }, 404);
      const cleanPhone = (t.phone || (t.chat_id?.includes("@") ? t.chat_id.split("@")[0] : "")).replace(/[^0-9]/g, "");
      if (cleanPhone.length < 7) {
        return json({ error: "No valid WhatsApp phone number on this task to send." }, 400);
      }
      const message = body.customText?.trim() || t.ai_message?.trim() || t.task;
      if (!message) {
        return json({ error: "No message content to send." }, 400);
      }
      const now = Date.now();
      const jid = resolveWhatsAppJid(t.chat_id, t.phone) || `${cleanPhone}@s.whatsapp.net`;
      const existingQueue = await kvGet(env, "gateway_outbound_queue") || [];
      existingQueue.push({ jid, text: message, bookingId: t.booking_id || t.id });
      await kvSet(env, "gateway_outbound_queue", existingQueue);
      await insertMessage(env, {
        id: `task:${crypto.randomUUID()}`,
        chat_id: jid,
        role: "assistant",
        sender: null,
        sender_name: "Nyra Rose",
        content: message,
        source: "whatsapp",
        model: "task:manual_send",
        neurons: 0,
        created_at: now
      }).catch(() => {
      });
      let updatedTodo = null;
      if (t.booking_id) {
        const b = await env.DB.prepare("SELECT * FROM bookings WHERE id = ?").bind(t.booking_id).first();
        if (b) {
          const nextCount = (b.followup_count || 0) + 1;
          let nextInterval = nextCount === 1 ? 12 : 24;
          let nextFollowupAt = Math.round(now + nextInterval * 3600 * 1e3);
          let nextStatus = b.status;
          let nextType = b.followup_type;
          if (nextCount >= 22) {
            nextFollowupAt = null;
            nextInterval = 0;
            nextStatus = "fake_lead";
            nextType = "rejected";
          } else if (b.followup_type === "call_reminder") {
            nextFollowupAt = null;
            nextInterval = 0;
          } else {
            nextType = "auto";
          }
          const updatedB = await updateBooking(env, b.id, {
            status: nextStatus,
            followup_type: nextType,
            followup_interval_hours: nextInterval,
            last_followup_at: now,
            followup_count: nextCount,
            next_followup_at: nextFollowupAt,
            custom_followup_msg: null
          });
          await syncBookingToTodo(env, updatedB, now);
          updatedTodo = await updateTodo(env, t.id, { sent_at: now });
        }
      } else {
        updatedTodo = await updateTodo(env, t.id, { completed: 1, sent_at: now, ai_message: message });
      }
      return json({ ok: true, queuedToGateway: true, todo: updatedTodo, message });
    }
    case "DELETE /api/todos": {
      const id = url.searchParams.get("id");
      if (!id) return json({ error: "id is required" }, 400);
      await deleteTodo(env, id);
      return json({ ok: true });
    }
    case "GET /api/bookings": {
      const status = url.searchParams.get("status") || void 0;
      const followupType = url.searchParams.get("followup_type") || void 0;
      const list = await getBookings(env, status, followupType);
      const now = Date.now();
      for (const b of list) {
        if (!b.timezone) {
          b.timezone = detectTimezoneFromPhone(b.phone || b.chat_id)?.code || "BD";
        }
        if (!b.call_time_ms && b.scheduled_at && (b.status === "booked" || b.status === "confirmed" || b.followup_type === "call_reminder")) {
          b.call_time_ms = parseScheduledTimeToMs(b.scheduled_at, b.timezone, b.created_at || now, b.phone || b.chat_id);
        }
      }
      return json({ bookings: list });
    }
    case "POST /api/bookings": {
      const body = await request.json();
      const now = Date.now();
      const status = body.status || "booked";
      const rawType = body.followupType || body.followup_type || (status === "booked" ? "call_reminder" : "auto");
      const effTz = body.timezone || detectTimezoneFromPhone(body.phone || body.chatId)?.code || "BD";
      const callTimeMs = body.scheduledAt ? parseScheduledTimeToMs(body.scheduledAt, effTz, now, body.phone || body.chatId) : null;
      const formattedScheduledAt = callTimeMs ? formatTimeInTimezone(callTimeMs, effTz, body.phone || body.chatId, now) : body.scheduledAt;
      let nextFollowupAt = null;
      let intervalHours = 2;
      if (body.customFollowupAt) {
        const parsed = typeof body.customFollowupAt === "number" ? body.customFollowupAt : Date.parse(body.customFollowupAt);
        if (!Number.isNaN(parsed)) nextFollowupAt = parsed;
      } else if (body.delayHours && body.delayHours > 0) {
        intervalHours = body.delayHours;
        nextFollowupAt = Math.round(now + body.delayHours * 3600 * 1e3);
      } else {
        const computed = computeNextFollowupState(
          {
            status,
            followup_type: rawType,
            scheduled_at: formattedScheduledAt,
            call_time_ms: callTimeMs,
            timezone: effTz,
            phone: body.phone,
            chat_id: body.chatId,
            created_at: now,
            last_client_reply_at: now
          },
          now
        );
        nextFollowupAt = computed.next_followup_at;
        intervalHours = computed.followup_interval_hours;
      }
      const booking = await createBooking(env, {
        chat_id: body.chatId || "manual_crm",
        client_name: body.clientName,
        phone: body.phone,
        email: body.email,
        scheduled_at: formattedScheduledAt,
        call_time_ms: callTimeMs,
        timezone: effTz,
        company_or_website: body.companyOrWebsite,
        requirements: body.requirements,
        status,
        followup_type: rawType,
        next_followup_at: nextFollowupAt,
        followup_interval_hours: intervalHours,
        last_client_reply_at: now,
        source: body.source || "dashboard",
        notes: body.notes,
        custom_followup_msg: body.customFollowupMsg
      });
      await syncBookingToTodo(env, booking, now);
      return json({ booking });
    }
    case "PATCH /api/bookings": {
      const body = await request.json();
      if (!body?.id) return json({ error: "id is required" }, 400);
      const { results } = await env.DB.prepare("SELECT * FROM bookings WHERE id = ?").bind(body.id).all();
      const existing = results?.[0];
      if (!existing) return json({ error: "Booking not found" }, 404);
      const now = Date.now();
      const patch = { ...body };
      let nextStatus = body.status ?? existing.status;
      let nextType = body.followup_type ?? existing.followup_type;
      const effTz = body.timezone ?? existing.timezone ?? detectTimezoneFromPhone(body.phone || existing.phone || existing.chat_id)?.code ?? "BD";
      patch.timezone = effTz;
      if (body.status && !body.followup_type) {
        if (body.status === "not_attended") nextType = "not_attended";
        else if (body.status === "buy_soon") nextType = "buy_soon";
        else if (body.status === "booked" || body.status === "confirmed") nextType = "call_reminder";
        else if (body.status === "not_interested" || body.status === "fake_lead") nextType = "rejected";
        else if (body.status === "lead" && (existing.followup_type === "call_reminder" || existing.followup_type === "rejected")) {
          nextType = "auto_day1";
        }
        patch.followup_type = nextType;
      } else if (body.followup_type && !body.status) {
        if (body.followup_type === "not_attended") nextStatus = "not_attended";
        else if (body.followup_type === "buy_soon") nextStatus = "buy_soon";
        else if (body.followup_type === "rejected") nextStatus = "not_interested";
        else if (body.followup_type === "call_reminder") nextStatus = "booked";
        else if (existing.status === "booked" || existing.status === "confirmed" || existing.status === "not_interested" || existing.status === "fake_lead") {
          nextStatus = "lead";
        }
        patch.status = nextStatus;
      }
      if (body.scheduled_at !== void 0 && body.scheduled_at !== existing.scheduled_at || body.timezone !== void 0 && body.timezone !== existing.timezone) {
        const rawSched = body.scheduled_at ?? existing.scheduled_at;
        patch.call_time_ms = parseScheduledTimeToMs(rawSched, effTz, now, body.phone || existing.phone || existing.chat_id);
        if (patch.call_time_ms && !body.customFollowupAt) {
          patch.scheduled_at = formatTimeInTimezone(patch.call_time_ms, effTz, body.phone || existing.phone || existing.chat_id, now);
        }
        if (nextStatus === "booked" || nextStatus === "confirmed" || nextType === "call_reminder") {
          patch.followup_type = "call_reminder";
          if (patch.call_time_ms) {
            const thirtyBefore = patch.call_time_ms - 30 * 60 * 1e3;
            patch.next_followup_at = thirtyBefore > now ? thirtyBefore : patch.call_time_ms > now ? now + 1e4 : null;
          } else {
            patch.next_followup_at = null;
          }
          patch.followup_interval_hours = 0;
        }
      }
      if (body.delayHours !== void 0 && body.delayHours > 0) {
        patch.followup_interval_hours = body.delayHours;
        patch.next_followup_at = Math.round(now + body.delayHours * 3600 * 1e3);
        if (!body.followup_type) patch.followup_type = "custom_timer";
      } else if (body.customFollowupAt !== void 0) {
        if (body.customFollowupAt === null || body.customFollowupAt === "") {
          patch.next_followup_at = null;
        } else {
          const parsed = typeof body.customFollowupAt === "number" ? body.customFollowupAt : Date.parse(body.customFollowupAt);
          if (!Number.isNaN(parsed)) {
            patch.next_followup_at = parsed;
            if (!body.followup_type) patch.followup_type = "client_date";
          }
        }
      } else if (body.followup_type || body.status) {
        if (nextType === "rejected" || nextStatus === "not_interested" || nextStatus === "fake_lead" || nextStatus === "completed" || nextStatus === "cancelled") {
          patch.next_followup_at = null;
          patch.followup_interval_hours = 0;
          if (nextStatus === "fake_lead" || nextStatus === "not_interested") {
            patch.followup_type = "rejected";
          }
        } else if (nextType === "call_reminder") {
          const cMs = patch.call_time_ms ?? existing.call_time_ms ?? parseScheduledTimeToMs(existing.scheduled_at, effTz, now, existing.phone || existing.chat_id);
          patch.call_time_ms = cMs;
          patch.followup_type = "call_reminder";
          if (cMs) {
            const thirtyBefore = cMs - 30 * 60 * 1e3;
            patch.next_followup_at = thirtyBefore > now ? thirtyBefore : cMs > now ? now + 1e4 : null;
          } else {
            patch.next_followup_at = null;
          }
          patch.followup_interval_hours = 0;
        } else if (nextType === "auto" || nextType === "auto_day1" || nextType === "day2_12h" || nextType === "days3_7_daily" || nextType === "days7_21_daily") {
          const count = existing.followup_count || 0;
          const interval = count === 0 ? 2 : count === 1 ? 12 : 24;
          patch.followup_interval_hours = interval;
          patch.next_followup_at = Math.round(now + interval * 3600 * 1e3);
          patch.followup_type = "auto";
        } else if (nextType === "on_hold" || nextType === "nurture") {
          patch.followup_interval_hours = 48;
          patch.next_followup_at = Math.round(now + 48 * 3600 * 1e3);
        } else if (nextType === "not_attended" || nextType === "buy_soon") {
          patch.followup_interval_hours = 24;
          patch.next_followup_at = Math.round(now + 24 * 3600 * 1e3);
        }
      }
      const booking = await updateBooking(env, body.id, patch);
      await syncBookingToTodo(env, booking, now);
      return json({ booking });
    }
    case "POST /api/bookings/followup": {
      const body = await request.json();
      if (!body?.id) return json({ error: "id is required" }, 400);
      const { results } = await env.DB.prepare("SELECT * FROM bookings WHERE id = ?").bind(body.id).all();
      const b = results?.[0];
      if (!b) return json({ error: "Booking not found" }, 404);
      const now = Date.now();
      if (body.saveCustomText && body.customText !== void 0) {
        b.custom_followup_msg = body.customText.trim() || null;
        await updateBooking(env, b.id, { custom_followup_msg: b.custom_followup_msg });
      }
      if (body.followupType && body.followupType !== b.followup_type) {
        const nextPatch = { followup_type: body.followupType };
        if (body.followupType !== "rejected" && (b.status === "not_interested" || b.status === "fake_lead")) {
          nextPatch.status = "lead";
          b.status = "lead";
        } else if (body.followupType === "not_attended") {
          nextPatch.status = "not_attended";
          b.status = "not_attended";
        } else if (body.followupType === "buy_soon") {
          nextPatch.status = "buy_soon";
          b.status = "buy_soon";
        } else if (body.followupType === "call_reminder") {
          nextPatch.status = "booked";
          b.status = "booked";
        }
        const computed = computeNextFollowupState({ ...b, ...nextPatch }, now);
        nextPatch.next_followup_at = computed.next_followup_at;
        nextPatch.followup_interval_hours = computed.followup_interval_hours;
        b.followup_type = body.followupType;
        b.next_followup_at = computed.next_followup_at;
        b.followup_interval_hours = computed.followup_interval_hours;
        await updateBooking(env, b.id, nextPatch);
      }
      if (b.followup_type === "rejected" || b.status === "not_interested" || b.status === "fake_lead") {
        await syncBookingToTodo(env, b, now);
        return json(
          {
            error: `Follow-ups are disabled for this lead (marked as ${b.status === "fake_lead" ? "Fake Lead" : "Rejected / Not Interested"}).`,
            disabled: true
          },
          400
        );
      }
      const generated = await generateSmartFollowupMessage(env, b, now);
      const message = body.customText?.trim() || generated;
      if (!message) {
        return json(
          {
            error: "Follow-up is disabled or not configured for this lead.",
            disabled: true
          },
          400
        );
      }
      const cleanPhone = (b.phone || b.chat_id?.split("@")[0] || "").replace(/[^0-9]/g, "");
      const waLink = cleanPhone ? `https://wa.me/${cleanPhone}?text=${encodeURIComponent(message)}` : null;
      let updatedBooking = b;
      let queuedToGateway = false;
      if (body.sendViaGateway) {
        const jid = resolveWhatsAppJid(b.chat_id, b.phone);
        if (!jid) {
          return json({ error: "No valid WhatsApp number on this lead to send directly." }, 400);
        }
        const existingQueue = await kvGet(env, "gateway_outbound_queue") || [];
        existingQueue.push({ jid, text: message, bookingId: b.id });
        await kvSet(env, "gateway_outbound_queue", existingQueue);
        await insertMessage(env, {
          id: `followup:${crypto.randomUUID()}`,
          chat_id: jid,
          role: "assistant",
          sender: null,
          sender_name: "Nyra Rose",
          content: message,
          source: "whatsapp",
          model: "crm:followup",
          neurons: 0,
          created_at: now
        }).catch(() => {
        });
        queuedToGateway = true;
      }
      if (body.markSent || body.sendViaGateway) {
        const nextCount = (b.followup_count || 0) + 1;
        let nextInterval = body.delayHours ?? (nextCount === 1 ? 12 : 24);
        let nextFollowupAt = null;
        let nextType = b.followup_type;
        let nextStatus = b.status;
        if (nextCount >= 22) {
          nextFollowupAt = null;
          nextInterval = 0;
          nextStatus = "fake_lead";
          nextType = "rejected";
        } else if (b.followup_type === "call_reminder") {
          nextFollowupAt = null;
          nextInterval = 0;
        } else {
          nextType = "auto";
          if (nextInterval > 0) {
            nextFollowupAt = Math.round(now + nextInterval * 3600 * 1e3);
          }
        }
        const patched = await updateBooking(env, b.id, {
          status: nextStatus,
          followup_type: nextType,
          followup_interval_hours: nextInterval,
          last_followup_at: now,
          followup_count: nextCount,
          next_followup_at: nextFollowupAt,
          custom_followup_msg: null
        });
        if (patched) updatedBooking = patched;
      }
      await syncBookingToTodo(env, updatedBooking, now);
      return json({
        message,
        waLink,
        queuedToGateway,
        status: updatedBooking.status,
        followupType: updatedBooking.followup_type,
        nextFollowupAt: updatedBooking.next_followup_at,
        clientName: updatedBooking.client_name,
        phone: updatedBooking.phone,
        followupCount: updatedBooking.followup_count,
        lastFollowupAt: updatedBooking.last_followup_at
      });
    }
    case "DELETE /api/bookings": {
      const id = url.searchParams.get("id");
      if (!id) return json({ error: "id is required" }, 400);
      await deleteBooking(env, id);
      return json({ ok: true });
    }
    // ── Leads CSV Export with Date Filter & Deep Details ──
    case "GET /api/bookings/export-csv": {
      let parseLeadDeal2 = function(rawReqs, rawNotes) {
        const raw = typeof rawReqs === "string" ? rawReqs : "";
        const dealMatch = raw.match(/💰\s*([^|📦🎬\n]+)/);
        const pkgMatch = raw.match(/📦\s*([^|💰🎬\n]+)/);
        const scopeMatch = raw.match(/🎬\s*([^|💰📦\n]+)/);
        let dealValue = dealMatch ? dealMatch[1].trim() : "";
        let pkg = pkgMatch ? pkgMatch[1].trim() : "";
        let scope = scopeMatch ? scopeMatch[1].trim() : "";
        if (!dealValue && !pkg && !scope && raw && raw !== "Video Editing Consultation") {
          scope = raw;
        }
        const notesStr = typeof rawNotes === "string" ? rawNotes : "";
        if (notesStr) {
          const moneyMatch = notesStr.match(/(?:\$|usd|bdt|tk|\b)\s*(\d+(?:,\d+)?(?:\.\d+)?)\s*(?:\$|usd|bdt|tk|\b)/i) || notesStr.match(/(?:\$)\s*(\d+(?:,\d+)?)/i);
          const videoCountMatch = notesStr.match(/(\d+)\s*(?:videos?|shorts?|reels?|vids?)/i);
          if (!dealValue && moneyMatch) dealValue = `$${moneyMatch[1]}`;
          if (!dealValue && videoCountMatch) dealValue = `${videoCountMatch[1]} videos`;
        }
        const parts = [];
        if (dealValue) parts.push(`Budget: ${dealValue}`);
        if (pkg) parts.push(`Package: ${pkg}`);
        if (scope) parts.push(`Scope: ${scope}`);
        const combinedDeal = parts.length > 0 ? parts.join(" | ") : dealValue || pkg || scope || "Standard Inquiry";
        return { dealValue, pkg, scope, combinedDeal };
      }, extractCompanyLink2 = function(companyOrWebsite, notes, requirements) {
        if (typeof companyOrWebsite === "string" && companyOrWebsite.trim()) return companyOrWebsite.trim();
        const textToScan = `${typeof notes === "string" ? notes : ""} ${typeof requirements === "string" ? requirements : ""}`;
        const urlMatch = textToScan.match(/https?:\/\/[^\s,;"')]+/i) || textToScan.match(/(?:www\.)[^\s,;"')]+/i);
        return urlMatch ? urlMatch[0] : "";
      }, csvCell2 = function(v) {
        if (v === null || v === void 0) return "";
        const s = String(v).replace(/\r\n/g, " ").replace(/\n/g, " ").trim();
        if (s.includes(",") || s.includes('"') || s.includes("\n")) {
          return `"${s.replace(/"/g, '""')}"`;
        }
        return s;
      };
      var parseLeadDeal = parseLeadDeal2, extractCompanyLink = extractCompanyLink2, csvCell = csvCell2;
      if (role !== "admin") {
        return new Response(JSON.stringify({ error: "Export CSV is not enabled for this workspace session." }), {
          status: 403,
          headers: { "Content-Type": "application/json" }
        });
      }
      const fromParam = url.searchParams.get("from")?.trim() || url.searchParams.get("startDate")?.trim() || "";
      const toParam = url.searchParams.get("to")?.trim() || url.searchParams.get("endDate")?.trim() || "";
      let fromMs = null;
      if (fromParam) {
        const parsed = Date.parse(fromParam.includes("T") ? fromParam : `${fromParam}T00:00:00+06:00`);
        if (!Number.isNaN(parsed)) fromMs = parsed;
      }
      let toMs = null;
      if (toParam) {
        const parsed = Date.parse(toParam.includes("T") ? toParam : `${toParam}T23:59:59.999+06:00`);
        if (!Number.isNaN(parsed)) toMs = parsed;
      }
      let sql = `
        SELECT b.id, b.client_name, b.phone, b.chat_id, b.email, b.status, b.followup_type,
               b.scheduled_at, b.timezone, b.company_or_website, b.requirements,
               b.source, b.notes, b.followup_count, b.next_followup_at,
               b.last_followup_at, b.created_at,
               c.name AS chat_pushname
        FROM bookings b
        LEFT JOIN chats c ON b.chat_id = c.id
      `;
      const conditions = [];
      const bindings = [];
      if (fromMs !== null) {
        conditions.push("b.created_at >= ?");
        bindings.push(fromMs);
      }
      if (toMs !== null) {
        conditions.push("b.created_at <= ?");
        bindings.push(toMs);
      }
      if (conditions.length > 0) {
        sql += " WHERE " + conditions.join(" AND ");
      }
      sql += " ORDER BY b.created_at DESC";
      const stmt = env.DB.prepare(sql);
      const { results } = await (bindings.length > 0 ? stmt.bind(...bindings) : stmt).all();
      const COLS = [
        "Name",
        "WhatsApp Number",
        "WhatsApp Username",
        "Date of Lead",
        "Company / Website Link",
        "Video Style / Requirements",
        "Package & Deal Value",
        "Budget / Deal Value",
        "Package Tier",
        "Video Count / Scope",
        "Lead Status",
        "Follow-Up Stage",
        "Follow-Up Count",
        "Scheduled Meeting",
        "Internal Notes",
        "Lead Source",
        "Raw Created Timestamp (ms)"
      ];
      const rows = [COLS.map(csvCell2).join(",")];
      for (const row of results || []) {
        const deal = parseLeadDeal2(row.requirements, row.notes);
        const websiteLink = extractCompanyLink2(row.company_or_website, row.notes, row.requirements);
        const cleanPhone = String(row.phone || (typeof row.chat_id === "string" && !row.chat_id.startsWith("manual") ? row.chat_id.replace(/@.*$/, "") : "")).replace(/[^\d+]/g, "");
        const username = typeof row.chat_pushname === "string" && row.chat_pushname.trim() ? row.chat_pushname.trim() : typeof row.chat_id === "string" && !row.chat_id.startsWith("manual") && !row.chat_id.startsWith("dashboard") ? row.chat_id.replace(/@.*$/, "") : String(row.client_name || "");
        const leadDateFormatted = row.created_at ? formatTimeInTimezone(Number(row.created_at), "BD", cleanPhone) : "";
        rows.push([
          csvCell2(row.client_name || row.chat_pushname || "New Lead"),
          csvCell2(cleanPhone),
          csvCell2(username),
          csvCell2(leadDateFormatted),
          csvCell2(websiteLink),
          csvCell2(deal.scope),
          csvCell2(deal.combinedDeal),
          csvCell2(deal.dealValue),
          csvCell2(deal.pkg),
          csvCell2(deal.scope),
          csvCell2(row.status),
          csvCell2(row.followup_type),
          csvCell2(row.followup_count ?? 0),
          csvCell2(row.scheduled_at || ""),
          csvCell2(row.notes || ""),
          csvCell2(row.source || "whatsapp"),
          csvCell2(row.created_at)
        ].join(","));
      }
      const BOM = "\uFEFF";
      const csv = BOM + rows.join("\r\n");
      let filename = "nyra-rose-leads";
      if (fromParam && toParam) {
        filename += `_${fromParam}_to_${toParam}`;
      } else if (fromParam) {
        filename += `_from_${fromParam}`;
      } else if (toParam) {
        filename += `_until_${toParam}`;
      } else {
        filename += `_all_${(/* @__PURE__ */ new Date()).toISOString().slice(0, 10)}`;
      }
      filename += ".csv";
      return new Response(csv, {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${filename}"`,
          "Cache-Control": "no-store"
        }
      });
    }
    // ── Budget & Vault Management (Management & Master Admin) ──
    case "GET /api/budget": {
      const typeParam = url.searchParams.get("type");
      const startDate = url.searchParams.get("startDate") || void 0;
      const endDate = url.searchParams.get("endDate") || void 0;
      const [entries, summary] = await Promise.all([
        getBudgetEntries(env, typeParam || void 0, startDate, endDate),
        getBudgetSummary(env)
      ]);
      return json({ ok: true, summary, entries });
    }
    case "POST /api/budget": {
      const body = await request.json();
      if (!body || body.type !== "income" && body.type !== "expense") {
        return json({ error: "Valid type ('income' or 'expense') is required" }, 400);
      }
      if (typeof body.amount !== "number" || isNaN(body.amount) || body.amount <= 0) {
        return json({ error: "Valid amount greater than 0 is required" }, 400);
      }
      if (!body.source || !body.source.trim()) {
        return json({ error: "Source / Client / Payee description is required" }, 400);
      }
      const entry = await createBudgetEntry(env, {
        type: body.type,
        date: body.date || (/* @__PURE__ */ new Date()).toISOString().slice(0, 10),
        amount: body.amount,
        source: body.source.trim(),
        category: body.category?.trim(),
        notes: body.notes?.trim()
      });
      const summary = await getBudgetSummary(env);
      return json({ ok: true, entry, summary });
    }
    case "DELETE /api/budget": {
      const id = url.searchParams.get("id");
      if (!id) return json({ error: "id is required" }, 400);
      const deleted = await deleteBudgetEntry(env, id);
      const summary = await getBudgetSummary(env);
      return json({ ok: true, deleted, summary });
    }
    case "GET /api/budget/export-csv": {
      let csvCell2 = function(val) {
        if (val === null || val === void 0) return '""';
        const str = String(val).replace(/"/g, '""');
        return `"${str}"`;
      };
      var csvCell = csvCell2;
      const typeParam = url.searchParams.get("type");
      const startDate = url.searchParams.get("startDate") || void 0;
      const endDate = url.searchParams.get("endDate") || void 0;
      const entries = await getBudgetEntries(env, typeParam || void 0, startDate, endDate);
      const summary = await getBudgetSummary(env);
      const COLS = [
        "Entry Type",
        "Date",
        "Amount ($)",
        "Source / Client / Payee",
        "Category",
        "Notes / Reference",
        "Record Created At"
      ];
      const rows = [COLS.map(csvCell2).join(",")];
      for (const e of entries) {
        rows.push([
          csvCell2(e.type.toUpperCase()),
          csvCell2(e.date),
          csvCell2(e.amount.toFixed(2)),
          csvCell2(e.source),
          csvCell2(e.category || ""),
          csvCell2(e.notes || ""),
          csvCell2(new Date(e.created_at).toISOString())
        ].join(","));
      }
      rows.push("");
      rows.push(["Summary", "", "", "", "", "", ""].map(csvCell2).join(","));
      rows.push(["TOTAL INCOME", "", `$${summary.totalIncome.toFixed(2)}`, `${summary.incomeCount} records`, "", "", ""].map(csvCell2).join(","));
      rows.push(["TOTAL EXPENSE", "", `$${summary.totalExpense.toFixed(2)}`, `${summary.expenseCount} records`, "", "", ""].map(csvCell2).join(","));
      rows.push(["TOTAL STOCK (NET RESERVE)", "", `$${summary.totalStock.toFixed(2)}`, "Available Vault Reserve", "", "", ""].map(csvCell2).join(","));
      const BOM = "\uFEFF";
      const csv = BOM + rows.join("\r\n");
      const filename = `vidmox_budget_vault_${(/* @__PURE__ */ new Date()).toISOString().slice(0, 10)}.csv`;
      return new Response(csv, {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${filename}"`,
          "Cache-Control": "no-store"
        }
      });
    }
    // ── WhatsApp Lead Broadcast & Campaign Studio Endpoints ──────────────────
    case "GET /api/broadcast/leads": {
      const fromParam = url.searchParams.get("from")?.trim() || "";
      const toParam = url.searchParams.get("to")?.trim() || "";
      const statusParam = url.searchParams.get("status")?.trim() || "all";
      const sourceParam = url.searchParams.get("source")?.trim() || "all";
      const searchParam = url.searchParams.get("q")?.trim().toLowerCase() || "";
      let fromMs = null;
      if (fromParam) {
        const parsed = Date.parse(fromParam.includes("T") ? fromParam : `${fromParam}T00:00:00+06:00`);
        if (!Number.isNaN(parsed)) fromMs = parsed;
      }
      let toMs = null;
      if (toParam) {
        const parsed = Date.parse(toParam.includes("T") ? toParam : `${toParam}T23:59:59.999+06:00`);
        if (!Number.isNaN(parsed)) toMs = parsed;
      }
      const seenPhones = /* @__PURE__ */ new Set();
      const leads = [];
      if (sourceParam !== "chats") {
        let sql = `
          SELECT b.id, b.client_name, b.phone, b.chat_id, b.email, b.status, b.followup_type,
                 b.scheduled_at, b.timezone, b.company_or_website, b.requirements,
                 b.source, b.notes, b.followup_count, b.next_followup_at,
                 b.last_followup_at, b.created_at,
                 c.name AS chat_pushname
          FROM bookings b
          LEFT JOIN chats c ON b.chat_id = c.chat_id
          WHERE (
            (b.phone IS NOT NULL AND b.phone != '')
            OR (b.chat_id IS NOT NULL AND (b.chat_id LIKE '%@s.whatsapp.net' OR b.chat_id LIKE '%@lid'))
          )
        `;
        const conditions = [];
        const bindings = [];
        if (fromMs !== null) {
          conditions.push("b.created_at >= ?");
          bindings.push(fromMs);
        }
        if (toMs !== null) {
          conditions.push("b.created_at <= ?");
          bindings.push(toMs);
        }
        if (statusParam && statusParam !== "all") {
          if (statusParam === "active") {
            conditions.push("b.status NOT IN ('cancelled', 'completed', 'not_interested', 'fake_lead')");
          } else {
            conditions.push("b.status = ?");
            bindings.push(statusParam);
          }
        }
        if (conditions.length > 0) {
          sql += " AND " + conditions.join(" AND ");
        }
        sql += " ORDER BY b.created_at DESC LIMIT 10000";
        const stmt = env.DB.prepare(sql);
        const { results } = await (bindings.length > 0 ? stmt.bind(...bindings) : stmt).all();
        for (const row of results || []) {
          const rawPhone = String(row.phone || (typeof row.chat_id === "string" && !row.chat_id.startsWith("manual") ? row.chat_id.replace(/@.*$/, "") : "")).replace(/[^\d+]/g, "");
          const digits = rawPhone.replace(/\D/g, "");
          if (digits.length < 7) continue;
          const cleanPhone = rawPhone.startsWith("+") ? rawPhone : `+${rawPhone}`;
          if (seenPhones.has(digits)) continue;
          seenPhones.add(digits);
          const fullName = String(row.client_name || row.chat_pushname || "Friend").trim();
          const firstName = fullName.split(/\s+/)[0] || fullName;
          const leadDateFormatted = row.created_at ? formatTimeInTimezone(Number(row.created_at), "BD", cleanPhone) : "";
          if (searchParam) {
            const matchName = fullName.toLowerCase().includes(searchParam);
            const matchPhone = digits.includes(searchParam.replace(/\D/g, ""));
            if (!matchName && !matchPhone) continue;
          }
          leads.push({
            id: String(row.id),
            name: fullName,
            firstName,
            phone: cleanPhone,
            digits,
            jid: resolveWhatsAppJid(typeof row.chat_id === "string" ? row.chat_id : null, cleanPhone) || `${digits}@s.whatsapp.net`,
            status: String(row.status || "lead"),
            requirements: String(row.requirements || ""),
            notes: String(row.notes || ""),
            source: "crm",
            createdAt: Number(row.created_at || 0),
            formattedDate: leadDateFormatted
          });
        }
      }
      if (sourceParam !== "bookings") {
        let chatSql = `
          SELECT c.chat_id, c.name, c.last_at
          FROM chats c
          WHERE c.is_group = 0
            AND (c.chat_id LIKE '%@s.whatsapp.net' OR c.chat_id LIKE '%@lid')
        `;
        const chatConditions = [];
        const chatBindings = [];
        if (fromMs !== null) {
          chatConditions.push("c.last_at >= ?");
          chatBindings.push(fromMs);
        }
        if (toMs !== null) {
          chatConditions.push("c.last_at <= ?");
          chatBindings.push(toMs);
        }
        if (chatConditions.length > 0) {
          chatSql += " AND " + chatConditions.join(" AND ");
        }
        chatSql += " ORDER BY c.last_at DESC LIMIT 10000";
        const chatStmt = env.DB.prepare(chatSql);
        const { results: chatResults } = await (chatBindings.length > 0 ? chatStmt.bind(...chatBindings) : chatStmt).all();
        for (const row of chatResults || []) {
          const rawChat = String(row.chat_id || "");
          const digits = rawChat.replace(/@.*$/, "").replace(/\D/g, "");
          if (digits.length < 7) continue;
          if (seenPhones.has(digits)) continue;
          seenPhones.add(digits);
          const fullName = String(row.name || "Friend").trim();
          const firstName = fullName.split(/\s+/)[0] || fullName;
          const cleanPhone = `+${digits}`;
          const leadDateFormatted = row.last_at ? formatTimeInTimezone(Number(row.last_at), "BD", cleanPhone) : "";
          if (searchParam) {
            const matchName = fullName.toLowerCase().includes(searchParam);
            const matchPhone = digits.includes(searchParam.replace(/\D/g, ""));
            if (!matchName && !matchPhone) continue;
          }
          if (statusParam && statusParam !== "all" && statusParam !== "active" && statusParam !== "lead") {
            continue;
          }
          leads.push({
            id: `chat_${digits}`,
            name: fullName,
            firstName,
            phone: cleanPhone,
            digits,
            jid: rawChat.includes("@") ? rawChat : `${digits}@s.whatsapp.net`,
            status: "lead",
            requirements: "Direct WhatsApp Contact",
            notes: "Direct 1-on-1 WhatsApp chat",
            source: "whatsapp",
            createdAt: Number(row.last_at || 0),
            formattedDate: leadDateFormatted
          });
        }
      }
      return json({ leads, count: leads.length, from: fromParam, to: toParam, source: sourceParam });
    }
    case "POST /api/broadcast/dispatch-single": {
      const body = await request.json();
      if (!body.phone && !body.jid || !body.text?.trim()) {
        return json({ error: "Phone number and message text are required." }, 400);
      }
      const digits = (body.phone || body.jid?.split("@")[0] || "").replace(/\D/g, "");
      if (digits.length < 7) {
        return json({ error: "Invalid phone number." }, 400);
      }
      const jid = resolveWhatsAppJid(body.jid, body.phone) || `${digits}@s.whatsapp.net`;
      const message = body.text.trim();
      const now = Date.now();
      const existingQueue = await kvGet(env, "gateway_outbound_queue") || [];
      existingQueue.push({ jid, text: message, bookingId: body.leadId });
      await kvSet(env, "gateway_outbound_queue", existingQueue);
      await insertMessage(env, {
        id: `broadcast:${crypto.randomUUID()}`,
        chat_id: jid,
        role: "assistant",
        sender: null,
        sender_name: "Nyra Rose",
        content: message,
        source: "whatsapp",
        model: "broadcast:direct",
        neurons: 0,
        created_at: now
      }).catch(() => {
      });
      if (body.leadId && !body.leadId.startsWith("chat_") && !body.leadId.startsWith("manual_")) {
        await env.DB.prepare(
          "UPDATE bookings SET last_followup_at = ?, followup_count = followup_count + 1 WHERE id = ?"
        ).bind(now, body.leadId).run().catch(() => {
        });
      }
      return json({ ok: true, jid, sentAt: now });
    }
    case "POST /api/broadcast/send-batch": {
      const body = await request.json();
      if (!Array.isArray(body.leads) || body.leads.length === 0) {
        return json({ error: "No leads selected for broadcast." }, 400);
      }
      if (!body.messageTemplate?.trim()) {
        return json({ error: "Message template is empty." }, 400);
      }
      const template = body.messageTemplate.trim();
      const now = Date.now();
      const outboundItems = [];
      const existingQueue = await kvGet(env, "gateway_outbound_queue") || [];
      let queuedCount = 0;
      for (const lead of body.leads) {
        const digits = (lead.phone || lead.jid?.split("@")[0] || "").replace(/\D/g, "");
        if (digits.length < 7) continue;
        const jid = resolveWhatsAppJid(lead.jid, lead.phone) || `${digits}@s.whatsapp.net`;
        const fullName = lead.name || "Friend";
        const firstName = lead.firstName || fullName.split(/\s+/)[0] || fullName;
        const deal = lead.requirements || "our video packages";
        let customized = template.replace(/\{first_name\}/gi, firstName).replace(/\{name\}/gi, fullName).replace(/\{deal\}/gi, deal).replace(/\{package\}/gi, deal);
        outboundItems.push({ jid, text: customized, bookingId: lead.id });
        insertMessage(env, {
          id: `broadcast:${crypto.randomUUID()}`,
          chat_id: jid,
          role: "assistant",
          sender: null,
          sender_name: "Nyra Rose",
          content: customized,
          source: "whatsapp",
          model: "broadcast:batch_campaign",
          neurons: 0,
          created_at: now
        }).catch(() => {
        });
        if (lead.id && !lead.id.startsWith("chat_") && !lead.id.startsWith("manual_")) {
          env.DB.prepare(
            "UPDATE bookings SET last_followup_at = ?, followup_count = followup_count + 1 WHERE id = ?"
          ).bind(now, lead.id).run().catch(() => {
          });
        }
        queuedCount++;
      }
      existingQueue.push(...outboundItems);
      await kvSet(env, "gateway_outbound_queue", existingQueue);
      const history = await kvGet(env, "broadcast_campaigns_history") || [];
      history.unshift({
        id: `camp_${Date.now()}`,
        dateFrom: body.fromDate || "All Time",
        dateTo: body.toDate || "All Time",
        messageSnippet: template.slice(0, 140),
        recipientCount: queuedCount,
        dispatchedAt: now
      });
      await kvSet(env, "broadcast_campaigns_history", history.slice(0, 30));
      return json({ ok: true, queuedCount });
    }
    case "GET /api/broadcast/history": {
      const history = await kvGet(env, "broadcast_campaigns_history") || [];
      return json({ history });
    }
  }
  return json({ error: "Not found" }, 404);
}
async function getAuthRole(request, env) {
  const header = request.headers.get("authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!given) return null;
  if (env.DASHBOARD_PASSWORD && await safeEqual(given, env.DASHBOARD_PASSWORD)) {
    return "admin";
  }
  const settings = await getSettings(env);
  const clientSecret = settings.clientPassword || "rose2026";
  if (clientSecret && await safeEqual(given, clientSecret)) {
    return "client";
  }
  return null;
}
async function checkSecret(request, secret) {
  if (!secret) return false;
  const header = request.headers.get("authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice(7) : "";
  return safeEqual(given, secret);
}
async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b))
  ]);
  return crypto.subtle.timingSafeEqual(digestA, digestB);
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });
}
export {
  index_default as default
};
