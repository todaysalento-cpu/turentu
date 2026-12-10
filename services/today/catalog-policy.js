export const catalogWriteRoles = Object.freeze(['titolare','responsabile']);
export const canWriteCatalog = role => catalogWriteRoles.includes(role);
