// A read projection over the Task and its existing version-bound situation.
// No additional current-state record or resolver is persisted.
export function projectTaskCurrent(task, latest=null) {
  const actionable=['open','in_progress','blocked','deferred'].includes(task.status);
  const situation=latest&&Number(latest.task_version)===Number(task.version)?latest:null;
  return {source:'live_d1_task',task_id:task.task_id,task_version:Number(task.version),status:task.status,actionable,
    situation_version:situation?.version??null,current_state:situation?.current_state??null,
    next_step:actionable?situation?.next_step??null:null,
    next_step_source:actionable&&situation?'task_situation':null,resume_note:null,
    situation_stale:!!latest&&!situation};
}

export function withResumeNote(current,capsule,state) {
  if(current.next_step_source==='resume_capsule')current={...current,next_step:null,next_step_source:null,resume_note:null};
  if(current.actionable&&current.situation_version===null&&state.status==='ready'&&String(current.task_version)===capsule.target_revision){
    return {...current,next_step:capsule.next_step,next_step_source:'resume_capsule',
      resume_note:{version:capsule.version,current_state:capsule.current_state,evidence_basis:capsule.evidence_basis}};
  }
  return {...current,resume_note:null};
}

export async function readTaskCurrent(db,task) {
  const latest=await db.prepare('SELECT version,task_version,current_state,next_step FROM task_situation_revisions WHERE task_id=?1 ORDER BY version DESC LIMIT 1').bind(task.task_id).first();
  return projectTaskCurrent(task,latest);
}
