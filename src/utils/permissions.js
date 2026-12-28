export const canEditContracts = (user) => !user?.recoveryPending && ['admin', 'editor'].includes(user?.role);

/** The same roles the database lets read them; anyone else just gets an empty list. */
export const canViewApprovals = (user) => ['admin', 'approver', 'editor'].includes(user?.role);

export const canDecideApproval = (user, request) => !user?.recoveryPending && (user?.role === 'admin' ||
  (user?.role === 'approver' && (!request?.approver_id || request.approver_id === user.id)));
