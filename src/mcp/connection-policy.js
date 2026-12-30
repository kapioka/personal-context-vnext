import {DomainError} from '../domain/errors.js';

// Per-transaction sizes stay fixed when the shared daily allowance changes.
export const CONNECTION_BATCH_LIMIT=3;
export const MAINTENANCE_LIMITS=Object.freeze({focals:120,daily:30,days:7,batch:CONNECTION_BATCH_LIMIT});
export const CONCENTRATED_MAINTENANCE_LIMITS=Object.freeze({focals:90,daily:90,days:7,batch:CONNECTION_BATCH_LIMIT});
export const maintenancePolicy=value=>value?.mode==='concentrated'?CONCENTRATED_MAINTENANCE_LIMITS:MAINTENANCE_LIMITS;
export function connectionPolicy(env={}) {
  const raw=env.KNOWLEDGE_CONNECTION_DAILY_LIMIT??'3';
  if(!/^[1-9][0-9]?$/.test(String(raw))||Number(raw)>30)
    throw new DomainError('connection_policy_invalid','Connection daily limit must be an integer from 1 to 30',503);
  return {daily_limit:Number(raw),batch_limit:CONNECTION_BATCH_LIMIT,execution_batch_limit:Math.ceil(Number(raw)/3),
    maintenance_focal_limit:MAINTENANCE_LIMITS.focals,maintenance_daily_limit:MAINTENANCE_LIMITS.daily,maintenance_days:MAINTENANCE_LIMITS.days};
}
