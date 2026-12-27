// Вычисляет статус ветки по массиву её сообщений (отсортированным по created_at).
// Состояния:
//   open               — начальная ветка
//   closure-pending    — после closure-proposal (из open)
//   closed             — после closure (из closure-pending)
//   closed-disputed    — если после closed появился critique
//   reopen             — возвращает в open (из closed / closed-disputed)
// Возвращает { thread_status, closed_at, after_closure_ids }.
function computeThreadStatus(messages) {
  const msgs = Array.isArray(messages) ? messages.slice() : [];
  msgs.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));

  let status = 'open';
  let closedAt = null;
  const afterClosureIds = [];
  let closedReached = false;

  for (const msg of msgs) {
    const kind = msg.kind;

    // ui-3: hide/unhide — события видимости ветки, не влияют на статус закрытия
    // и не считаются сообщениями «после закрытия».
    if (kind === 'hide' || kind === 'unhide') continue;

    if (kind === 'closure-proposal' && status === 'open') {
      status = 'closure-pending';
    } else     if (kind === 'closure' && status === 'closure-pending') {
      status = 'closed';
      closedAt = msg.created_at;
      closedReached = true;
      continue; // closure message itself is not "after closure"
    } else if (kind === 'critique' && status === 'closed') {
      status = 'closed-disputed';
    } else if (kind === 'reopen' && (status === 'closed' || status === 'closed-disputed')) {
      status = 'open';
      closedAt = null;
      closedReached = false;
      afterClosureIds.length = 0;
      continue; // reopen resets, don't add reopen message itself
    }

    if (closedReached && (status === 'closed' || status === 'closed-disputed')) {
      afterClosureIds.push(msg.id);
    }
  }

  return {
    thread_status: status,
    closed_at: closedAt,
    after_closure_ids: afterClosureIds
  };
}

module.exports = { computeThreadStatus };
