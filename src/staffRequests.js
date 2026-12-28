const { randomUUID } = require('node:crypto');
/**
 * Doctor leave / working-hours requests and the manager alerts they raise.
 * The shared store keeps the saved copy; this restores it after a restart.
 */
function createStaffRequests({ getBranch }) {
  const requests = [];
  const alerts = [];

  function hydrate(alert) {
    const branch = getBranch(alert.targetBranchId);
    const branchName = branch?.name || '';
    return {
      ...alert,
      branchId: alert.targetBranchId,
      branchName,
      region: branch?.region || null,
      regionLabel: branch?.region ? `${branchName}, ${branch.region}` : branchName,
      detectedLabel: `${alert.time || 'Today'}, ${alert.clock || ''}`.trim(),
      investigation: null,
      requestDetail: null,
      requestId: null,
    };
  }

  const api = {
    createDoctorScheduleRequest(input = {}) {
      const now = new Date();
      const created = input.createdAt || now.toISOString();
      const id = input.id || `dsr-${randomUUID()}`;
      const alertId = input.alertId || `malert-dsr-${randomUUID()}`;
      const mode = String(input.mode || 'hours').toLowerCase() === 'leave' ? 'leave' : 'hours';
      const doctorName = String(input.doctorName || 'Doctor').trim() || 'Doctor';
      const leaveFrom = input.leaveFrom || null;
      const leaveTo = input.leaveTo || leaveFrom;
      const reason = String(input.reason || '').trim();
      const request = {
        id,
        alertId,
        mode,
        status: 'pending',
        doctorUid: input.doctorUid || null,
        doctorId: input.doctorId || null,
        doctorName,
        branchId: input.branchId,
        leaveFrom,
        leaveTo,
        reason,
        weeklySchedule: input.weeklySchedule || null,
        createdAt: created,
        updatedAt: created,
        decidedAt: null,
        decisionNote: null,
      };
      requests.unshift(request);

      const alert = {
        id: alertId,
        title: mode === 'leave' ? 'Doctor Leave Request' : 'Doctor Schedule Change',
        clock: new Date(created).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
        time: new Date(created).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
        body:
          mode === 'leave'
            ? `${doctorName} requested leave${leaveFrom ? ` from ${leaveFrom} to ${leaveTo}` : ''}.`
            : `${doctorName} requested updated working hours.`,
        detail: reason || 'Review and approve or decline this doctor request.',
        type: 'doctor_schedule',
        status: 'unread',
        actionNeeded: true,
        primaryAction: null,
        resolvedAction: null,
        targetBranchId: input.branchId,
        scheduleRequestId: id,
        doctorUid: request.doctorUid,
        doctorName,
        reason,
        mode,
      };
      alerts.unshift(alert);
      return { request, alert: hydrate(alert) };
    },

    /** Re-load a saved request after a restart, keeping any decision. */
    restoreDoctorScheduleRequest(saved) {
      if (!saved?.id || requests.some((item) => item.id === saved.id)) return;
      api.createDoctorScheduleRequest(saved);
      if (saved.status !== 'pending') {
        Object.assign(requests[0], saved);
        Object.assign(alerts[0], {
          status: saved.status === 'approved' ? 'reviewed' : 'declined',
          actionNeeded: false,
          resolvedAction: saved.status === 'approved' ? 'approve' : 'decline',
        });
      }
    },

    listDoctorScheduleRequests({ doctorUid, branchId } = {}) {
      return requests.filter(
        (item) =>
          (!doctorUid || !item.doctorUid || item.doctorUid === doctorUid) &&
          (!branchId || item.branchId === branchId)
      );
    },
    getDoctorScheduleRequest: (id) => requests.find((item) => item.id === id) || null,

    listManagerAlerts(branchId) {
      const items = alerts.filter((alert) => alert.targetBranchId === branchId).map(hydrate);
      const branch = getBranch(branchId);
      return {
        stats: {
          all: items.length,
          unread: items.filter((item) => item.status === 'unread').length,
          actionNeeded: items.filter((item) => item.actionNeeded).length,
        },
        filters: ['All', 'Unread', 'Action Required'],
        region: branch?.region || null,
        branch: branch ? { id: branch.id, name: branch.name, city: branch.city, region: branch.region } : null,
        items,
      };
    },
    getManagerAlert(branchId, id) {
      // A manager may only open alerts addressed to their own branch.
      const alert = alerts.find((item) => item.id === id && item.targetBranchId === branchId);
      return alert ? hydrate(alert) : null;
    },

    updateManagerAlert(branchId, id, input = {}) {
      const alert = alerts.find((item) => item.id === id && item.targetBranchId === branchId);
      if (!alert) return null;
      const action = String(input.action || '').toLowerCase();
      const decision = action.startsWith('approve') ? 'approved' : action.startsWith('decline') ? 'declined' : null;
      if (decision && alert.actionNeeded) {
        alert.status = decision === 'approved' ? 'reviewed' : 'declined';
        alert.actionNeeded = false;
        alert.resolvedAction = decision === 'approved' ? 'approve' : 'decline';
        const request = requests.find((item) => item.id === alert.scheduleRequestId);
        if (request) {
          request.status = decision;
          request.decidedAt = new Date().toISOString();
          request.updatedAt = request.decidedAt;
          request.decisionNote = input.reason || input.note || null;
        }
      } else if (input.status) {
        alert.status = String(input.status).toLowerCase();
      }
      alert.updatedAt = new Date().toISOString();
      return hydrate(alert);
    },
  };
  return api;
}

module.exports = { createStaffRequests };
