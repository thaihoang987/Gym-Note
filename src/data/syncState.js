// Trạng thái đồng bộ: phần thuần (không phụ thuộc React/DOM) để dễ kiểm thử.

// Trạng thái tổng hợp hiển thị cho người dùng
//   auth     phiên đăng nhập không còn hợp lệ (bị thiết bị khác thay thế / hết hạn), hàng đợi được giữ nguyên
//   offline  không có kết nối tới server
//   syncing  đang gửi hàng đợi
//   error    có thao tác bị server từ chối nhiều lần (cần người dùng xử lý)
//   pending  có thao tác đang chờ gửi
//   ok       không còn gì chờ
export function deriveSyncState({ online, flushing, authBlocked, entries = [] }) {
  const failed = entries.filter((entry) => entry.syncStatus === 'failed').length;
  const pending = entries.length - failed;
  let state = 'ok';
  if (authBlocked) state = 'auth';
  else if (!online) state = 'offline';
  else if (flushing) state = 'syncing';
  else if (failed > 0) state = 'error';
  else if (pending > 0) state = 'pending';
  return { state, failed, pending, total: entries.length };
}

// Thao tác nào đã gây ra `failed`, và những thao tác phụ thuộc vào chúng (gửi vô nghĩa nếu bỏ mục tạo ra chúng).
// Trả về hàng đợi mới sau khi bỏ.
export function discardFailedEntries(queue) {
  const failedEntries = queue.filter((entry) => entry.syncStatus === 'failed');
  const deadSessions = new Set(failedEntries.filter((e) => e.type === 'createSession').map((e) => String(e.sessionId)));
  const deadGroups = new Set(failedEntries.filter((e) => e.type === 'createGroup').map((e) => String(e.groupId)));
  const deadRoutines = new Set(failedEntries.filter((e) => e.type === 'routineOp' && e.op === 'create').map((e) => String(e.routineId)));
  const deadRules = new Set(failedEntries.filter((e) => e.type === 'assignScheduleRule').map((e) => String(e.ruleId)));
  const deadWeights = new Set(failedEntries.filter((e) => e.type === 'bodyWeightOp' && e.op === 'add').map((e) => String(e.id)));
  return queue.filter((entry) => {
    if (entry.syncStatus === 'failed') return false;
    if (entry.type !== 'createSession' && entry.sessionId !== undefined && deadSessions.has(String(entry.sessionId))) return false;
    if (entry.groupId !== undefined && deadGroups.has(String(entry.groupId))) return false;
    if (Array.isArray(entry.groupIds) && entry.groupIds.some((id) => deadGroups.has(String(id)))) return false;
    if (entry.routineId !== undefined && deadRoutines.has(String(entry.routineId))) return false;
    if (Array.isArray(entry.routineIds) && entry.routineIds.some((id) => deadRoutines.has(String(id)))) return false;
    if (entry.type === 'deleteScheduleRule' && deadRules.has(String(entry.ruleId))) return false;
    if (entry.type === 'bodyWeightOp' && entry.op !== 'add' && deadWeights.has(String(entry.id))) return false;
    return true;
  });
}

// Đặt lại các mục lỗi để thử lại (số lần thử về 0)
export function retryFailedEntries(queue, opId) {
  return queue.map((entry) => (
    (opId ? entry.opId === opId : entry.syncStatus === 'failed')
      // opId mới: server nhớ phản hồi lỗi theo opId, giữ opId cũ thì thử lại vẫn nhận đúng lỗi cũ
      ? { ...entry, opId: globalThis.crypto?.randomUUID?.() || `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`, syncStatus: 'pending', attempts: 0, lastError: undefined }
      : entry
  ));
}

// Bỏ một thao tác cùng các thao tác phụ thuộc vào thứ nó tạo ra
export function discardEntry(queue, opId) {
  const target = queue.find((entry) => entry.opId === opId);
  if (!target) return queue;
  return discardFailedEntries(queue.map((entry) => (entry.opId === opId ? { ...entry, syncStatus: 'failed' } : entry)));
}

// Khoá i18n mô tả thao tác: sync_op_<type> hoặc sync_op_<type>_<op>
export function entryLabelKey(entry) {
  return entry.op ? `sync_op_${entry.type}_${entry.op}` : `sync_op_${entry.type}`;
}

export function exportOutboxJson(queue, meta = {}) {
  return JSON.stringify({ exportedAt: new Date().toISOString(), ...meta, entries: queue }, null, 2);
}
