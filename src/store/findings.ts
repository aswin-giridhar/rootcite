// Findings are stored per user (anonymous uid). Only verified claims + routing records —
// never raw samples (Firestore rules also reject t / v / samples / raw keys).
import { addDoc, collection, getDocs, limit, orderBy, query, serverTimestamp } from "firebase/firestore";
import { db, ensureUser } from "../firebase";
import type { VerifiedClaim } from "../core/verifier";
import type { RoutingRecord } from "../ai/run";

export interface FindingInput {
  summary: string;
  faultClass: string;
  rootChannel: string;
  claims: VerifiedClaim[];
  record: RoutingRecord;
  verdict: "confirmed" | "rejected";
  source: string;
}

export async function saveFinding(f: FindingInput): Promise<string> {
  const user = await ensureUser();
  const ref = await addDoc(collection(db, "users", user.uid, "findings"), {
    ...f,
    claims: f.claims.map((c) => ({ ...c })),
    record: { ...f.record },
    createdAt: serverTimestamp(),
  });
  return ref.id;
}

export async function listFindings(n = 20): Promise<(FindingInput & { id: string })[]> {
  const user = await ensureUser();
  const snap = await getDocs(query(collection(db, "users", user.uid, "findings"), orderBy("createdAt", "desc"), limit(n)));
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as FindingInput) }));
}
