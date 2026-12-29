import type { Db } from "../connection.js";
import type { EncryptedToken } from "../../crypto.js";
import type { AddressRow, AddressStatus, CreateAddressParams } from "../../types/index.js";
import { parseDisabledRails, serializeDisabledRails, type RailId } from "../../rails.js";
import { parsePaymentMethods, serializePaymentMethods, type PaymentMethod } from "../../payment-methods.js";
import { parseArkadeAssets } from "../../arkade-assets.js";
import { storedInbox, type ContactRequests } from "../../contact-requests.js";

interface AddressRecord {
  id: number;
  domain_id: number;
  username: string;
  session_id: string | null;
  token_ciphertext: Uint8Array | null;
  token_iv: Uint8Array | null;
  token_tag: Uint8Array | null;
  claim_code_hash: Uint8Array | null;
  status: string;
  metadata: string | null;
  arkade_address: string | null;
  claim_public_key: string | null;
  boarding_address: string | null;
  disabled_rails: string | null;
  payment_methods: string | null;
  contact_requests: string | null;
  arkade_assets: string | null;
  session_lnurl: number;
  created_at: number;
  updated_at: number;
}

function buf(v: Uint8Array | null): Buffer | null {
  return v == null ? null : Buffer.from(v);
}

function rowToAddress(r: AddressRecord): AddressRow {
  const enc: EncryptedToken | null =
    r.token_ciphertext && r.token_iv && r.token_tag
      ? { ciphertext: Buffer.from(r.token_ciphertext), iv: Buffer.from(r.token_iv), tag: Buffer.from(r.token_tag) }
      : null;
  return {
    id: r.id,
    domainId: r.domain_id,
    username: r.username,
    sessionId: r.session_id,
    encryptedToken: enc,
    claimCodeHash: buf(r.claim_code_hash),
    status: r.status as AddressStatus,
    metadata: r.metadata,
    arkadeAddress: r.arkade_address,
    claimPublicKey: r.claim_public_key,
    boardingAddress: r.boarding_address,
    disabledRails: parseDisabledRails(r.disabled_rails),
    paymentMethods: parsePaymentMethods(r.payment_methods),
    contactRequests: storedInbox(r.contact_requests),
    arkadeAssets: parseArkadeAssets(r.arkade_assets),
    sessionLnurl: r.session_lnurl === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export class AddressesRepo {
  constructor(private db: Db) {}

  create(p: CreateAddressParams): AddressRow {
    const now = Date.now();
    const enc = p.encryptedToken ?? null;
    const info = this.db
      .prepare(
        `INSERT INTO addresses
           (domain_id, username, session_id, token_ciphertext, token_iv, token_tag,
            claim_code_hash, status, metadata, session_lnurl, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        p.domainId,
        p.username.toLowerCase(),
        p.sessionId ?? null,
        enc?.ciphertext ?? null,
        enc?.iv ?? null,
        enc?.tag ?? null,
        p.claimCodeHash ?? null,
        p.status,
        p.metadata ?? null,
        p.sessionLnurl ? 1 : 0,
        now,
        now,
      );
    return this.getById(Number(info.lastInsertRowid))!;
  }

  getById(id: number): AddressRow | undefined {
    const r = this.db.prepare("SELECT * FROM addresses WHERE id = ?").get(id) as AddressRecord | undefined;
    return r ? rowToAddress(r) : undefined;
  }

  getByDomainAndUsername(domainId: number, username: string): AddressRow | undefined {
    const r = this.db
      .prepare("SELECT * FROM addresses WHERE domain_id = ? AND username = ?")
      .get(domainId, username.toLowerCase()) as AddressRecord | undefined;
    return r ? rowToAddress(r) : undefined;
  }

  getReservedByClaimCode(domainId: number, codeHash: Buffer): AddressRow | undefined {
    const r = this.db
      .prepare("SELECT * FROM addresses WHERE domain_id = ? AND claim_code_hash = ? AND status = 'reserved'")
      .get(domainId, codeHash) as AddressRecord | undefined;
    return r ? rowToAddress(r) : undefined;
  }

  getSessionLnurl(domainId: number, sessionId: string): AddressRow | undefined {
    const r = this.db
      .prepare("SELECT * FROM addresses WHERE domain_id = ? AND session_id = ? AND session_lnurl = 1 AND status = 'active'")
      .get(domainId, sessionId) as AddressRecord | undefined;
    return r ? rowToAddress(r) : undefined;
  }

  rename(id: number, username: string): void {
    this.db.prepare("UPDATE addresses SET username = ?, contact_requests = NULL, updated_at = ? WHERE id = ?").run(username.toLowerCase(), Date.now(), id);
  }

  listBySessionId(sessionId: string): AddressRow[] {
    const rows = this.db.prepare("SELECT * FROM addresses WHERE session_id = ?").all(sessionId) as unknown as AddressRecord[];
    return rows.map(rowToAddress);
  }

  countActiveBySessionId(sessionId: string): number {
    const r = this.db
      .prepare("SELECT COUNT(*) AS c FROM addresses WHERE session_id = ? AND status = 'active'")
      .get(sessionId) as { c: number };
    return r.c;
  }

  updateStatus(id: number, status: AddressStatus): void {
    this.db.prepare("UPDATE addresses SET status = ?, contact_requests = CASE WHEN ? = 'active' THEN contact_requests END, updated_at = ? WHERE id = ?").run(status, status, Date.now(), id);
  }

  setContactRequests(id: number, inbox: ContactRequests | null): void {
    this.db.prepare("UPDATE addresses SET contact_requests = ?, updated_at = ? WHERE id = ?")
      .run(inbox ? JSON.stringify(inbox) : null, Date.now(), id);
  }

  setOfflineReceive(id: number, arkadeAddress: string, claimPublicKey: string, opts: {
    boardingAddress?: string;
    methods?: readonly PaymentMethod[];
    arkadeAssets?: readonly string[];
  } = {}): void {
    this.db
      .prepare(`UPDATE addresses SET arkade_address = ?, claim_public_key = ?,
        boarding_address = COALESCE(?, boarding_address),
        payment_methods = COALESCE(?, payment_methods),
        arkade_assets = COALESCE(?, arkade_assets), updated_at = ? WHERE id = ?`)
      .run(arkadeAddress, claimPublicKey, opts.boardingAddress ?? null,
        opts.methods ? serializePaymentMethods(opts.methods) : null,
        opts.arkadeAssets ? JSON.stringify(opts.arkadeAssets) : null, Date.now(), id);
  }

  /** The onchain rail's destination. Separate from setOfflineReceive because the
   *  two are independent: registering an Arkade identity says nothing about
   *  wanting to be paid on-chain, and passing null withdraws the rail. */
  setBoardingAddress(id: number, boardingAddress: string | null): void {
    this.db
      .prepare("UPDATE addresses SET boarding_address = ?, updated_at = ? WHERE id = ?")
      .run(boardingAddress, Date.now(), id);
  }

  /** Replace the per-address rail policy (operator-controlled, per LNURL). */
  setDisabledRails(id: number, rails: readonly RailId[]): void {
    this.db
      .prepare("UPDATE addresses SET disabled_rails = ?, updated_at = ? WHERE id = ?")
      .run(serializeDisabledRails(rails), Date.now(), id);
  }

  /** Replace the receiver's registered payment methods; an empty list withdraws them all. */
  setPaymentMethods(id: number, methods: readonly PaymentMethod[]): void {
    this.db
      .prepare("UPDATE addresses SET payment_methods = ?, updated_at = ? WHERE id = ?")
      .run(serializePaymentMethods(methods), Date.now(), id);
  }

  list(filter: {
    domainId?: number; status?: AddressStatus; q?: string; withArkadeAddress?: boolean;
    before?: { createdAt: number; id: number }; limit: number;
  }): AddressRow[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    // ponytail: a domainId page sorts its whole domain (the UNIQUE index wins); index (domain_id, created_at, id, status, username) if that bites.
    if (filter.domainId != null) { where.push("domain_id = ?"); params.push(filter.domainId); }
    if (filter.status) { where.push("status = ?"); params.push(filter.status); }
    if (filter.q) {
      const escaped = filter.q.toLowerCase().replace(/[%_\\]/g, "\\$&");
      where.push("username LIKE ? ESCAPE '\\'");
      params.push(`%${escaped}%`);
    }
    if (filter.withArkadeAddress) where.push("arkade_address != ''");
    if (filter.before) { where.push("(created_at, id) < (?, ?)"); params.push(filter.before.createdAt, filter.before.id); }
    params.push(filter.limit);
    const sql = `SELECT * FROM addresses ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC, id DESC LIMIT ?`;
    return (this.db.prepare(sql).all(...params) as unknown as AddressRecord[]).map(rowToAddress);
  }

  count(): number {
    return (this.db.prepare("SELECT COUNT(*) AS c FROM addresses").get() as { c: number }).c;
  }

  delete(id: number): void {
    this.db.prepare("DELETE FROM addresses WHERE id = ?").run(id);
  }

  /** Bind a (reserved) address to a wallet: store token + session, clear claim code, activate. */
  bind(id: number, opts: { sessionId: string; encryptedToken: EncryptedToken }): void {
    this.db
      .prepare(
        `UPDATE addresses SET
           session_id = ?, token_ciphertext = ?, token_iv = ?, token_tag = ?,
           claim_code_hash = NULL, contact_requests = NULL, status = 'active', updated_at = ?
         WHERE id = ?`,
      )
      .run(opts.sessionId, opts.encryptedToken.ciphertext, opts.encryptedToken.iv, opts.encryptedToken.tag, Date.now(), id);
  }

  /** False unless the row is still a reservation: a claimed address has no code left to replace. */
  setReservationCode(id: number, codeHash: Buffer): boolean {
    return this.db
      .prepare("UPDATE addresses SET claim_code_hash = ?, updated_at = ? WHERE id = ? AND status = 'reserved'")
      .run(codeHash, Date.now(), id).changes === 1;
  }
}
