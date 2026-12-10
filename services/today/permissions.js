export const canManage = role => ['titolare','responsabile'].includes(role);
export const canManageMembers = role => role === 'titolare';
