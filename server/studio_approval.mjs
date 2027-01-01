// v1.3.0 (HST-32): what one click on "Approve" of a Studio plan counts for, and for how long. Pure: no store, no clock.
//
// An approval is the scope the user saw on the card: each department with its folders, the kind of work it gets (its own folders, or only exact
// files outside of all departments) and, for the second kind, its own list of these files, and the permission of the chat
// (StateStore.permissionStamp()). A file approved for one department is not approved for another. It is never a yes or no: whoever wants to use it
// builds the scope of now and compares. What is no longer the same needs a new click.
export const APPROVAL_VERSION = 1;

const fileKey = (f) => String(f).replace(/\\/g, "/").toLowerCase();
const fileSet = (x) => new Set((Array.isArray(x?.files) ? x.files : []).map(fileKey));
const deptKey = (d) => JSON.stringify([d?.id ?? null, d?.work ?? null, (Array.isArray(d?.owns) ? d.owns : []).map(fileKey).sort()]);
const depts = (x) => (Array.isArray(x?.depts) ? x.depts : []);
const deptSet = (x) => new Set(depts(x).map(deptKey));
/** Whose file is it? One entry per department, kind of work and file. */
const ownFiles = (x) => new Set(depts(x).flatMap((d) => [...fileSet(d)].map((f) => `${deptKey(d)} ${f}`)));
const within = (part, whole) => [...part].every((k) => whole.has(k));
const same = (a, b) => a.size === b.size && within(a, b);
const real = (a) => a !== null && typeof a === "object" && a.v === APPROVAL_VERSION && typeof a.permission === "string";

/** Why this approval is not one for exactly this scope, in plain words, or null when it is. */
export function approvalProblem(approval, scope) {
  if (!real(approval)) return "This plan was saved without what it was approved for.";
  if (approval.permission !== scope.permission) return "The permission mode of this chat changed after the plan was shown.";
  if (!same(fileSet(approval), fileSet(scope))) return "The files outside the departments are not the ones the plan showed.";
  if (!same(deptSet(approval), deptSet(scope))) return "The departments or their folders changed after the plan was shown.";
  if (!same(ownFiles(approval), ownFiles(scope))) return "The files outside the departments are not divided as the plan showed.";
  return null;
}

/** Does this approval still hold for this scope, which may be a part of it? It never holds for a file, a folder or a department more. */
export const approvalCovers = (approval, scope) => real(approval) && approval.permission === scope.permission && within(fileSet(scope), fileSet(approval)) && within(deptSet(scope), deptSet(approval)) && within(ownFiles(scope), ownFiles(approval));

/**
 * Did something change since this approval was given, so that it has to be renewed whatever the mode of the chat is now? The permission, or the folders
 * or files of a department it names for that kind of work. A department it never named is no change. Without an approval nothing is outdated.
 */
export function approvalOutdated(approval, scope) {
  if (!approval) return false;
  const named = depts(scope).filter((d) => depts(approval).some((a) => a?.id === d.id && a?.work === d.work));
  return !approvalCovers(approval, { ...scope, files: named.flatMap((d) => d.files || []), depts: named });
}
