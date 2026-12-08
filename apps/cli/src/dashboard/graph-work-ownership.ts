import { withClient } from "../../../../packages/storage/src/client.js";
import { workIntentsConflict, type WorkIntent } from "../../../../packages/reliability-control/src/index.js";

export type GraphWorkOwnership = {
  available: boolean;
  owners: Array<Pick<WorkIntent, "owner" | "fileScopes" | "expiresAt">>;
  conflicts: Array<{ left: string; right: string }>;
};

export function summarizeGraphWorkOwnership(intents: WorkIntent[]): GraphWorkOwnership {
  const conflicts: GraphWorkOwnership["conflicts"] = [];
  intents.forEach((left, index) => {
    intents.slice(index + 1).forEach(right => {
      if (left.projectId === right.projectId && workIntentsConflict(left, right)) conflicts.push({left:left.owner,right:right.owner});
    });
  });
  return {available:true,owners:intents.map(({owner,fileScopes,expiresAt})=>({owner,fileScopes,expiresAt})),conflicts};
}

/** Exact selected project only, independently of the graph's historical run scope. */
export async function loadGraphWorkOwnership(projectRootUri: string): Promise<GraphWorkOwnership> {
  try {
    return await withClient(async client => {
      const result = await client.query<WorkIntent>(
        `select p.id::text as "projectId", w.owner, w.objective_hash as "objectiveHash",
          w.file_scopes as "fileScopes", w.expires_at::text as "expiresAt", w.fencing_token::text as "fencingToken"
         from projects p left join work_intents w on w.project_id=p.id::text and w.expires_at>now()
         where p.root_uri=$1 order by w.owner`, [projectRootUri]);
      if (!result.rows.length) return {available:false,owners:[],conflicts:[]};
      return summarizeGraphWorkOwnership(result.rows.filter(row=>row.owner!==null));
    });
  } catch { return {available:false,owners:[],conflicts:[]}; }
}
