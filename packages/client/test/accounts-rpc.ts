import { getBase58Encoder, getBase64Decoder, type Address, type Rpc, type SolanaRpcApi } from "@solana/kit";

/** Devnet's genesis hash, which the fake reports unless told otherwise. */
const DEVNET = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

type Account = { readonly owner: Address; readonly data: Uint8Array };
type Filter = { readonly dataSize?: bigint; readonly memcmp?: { readonly offset: bigint; readonly bytes: string } };

function encoded(account: Account) {
  return {
    data: [getBase64Decoder().decode(account.data), "base64"],
    executable: false,
    lamports: 1_000_000n,
    owner: account.owner,
    space: BigInt(account.data.length),
  };
}

/** Whether `account` passes `filter`, as a node applies `getProgramAccounts` filters. */
function passes(account: Account, filter: Filter): boolean {
  if (filter.dataSize !== undefined) return BigInt(account.data.length) === filter.dataSize;
  if (filter.memcmp) {
    const expected = getBase58Encoder().encode(filter.memcmp.bytes);
    const start = Number(filter.memcmp.offset);
    return expected.every((byte, index) => account.data[start + index] === byte);
  }
  return true;
}

/**
 * A node that answers `getAccountInfo` and `getMultipleAccounts` from `accounts`, as `fetchEncodedAccount` and
 * `fetchEncodedAccounts` read them, `getProgramAccounts` with its
 * `dataSize` and base58 `memcmp` filters, and `getGenesisHash`.
 */
export function accountsRpc(accounts: ReadonlyMap<Address, Account>, options: { readonly genesis?: string } = {}): Rpc<SolanaRpcApi> {
  const getAccountInfo = (target: Address) => ({
    send: async () => {
      const account = accounts.get(target);
      return { value: account ? encoded(account) : null };
    },
  });
  const getMultipleAccounts = (targets: readonly Address[]) => ({
    send: async () => ({
      value: targets.map((target) => {
        const account = accounts.get(target);
        return account ? encoded(account) : null;
      }),
    }),
  });
  const getProgramAccounts = (program: Address, config: { readonly filters?: readonly Filter[] } = {}) => ({
    send: async () =>
      [...accounts]
        .filter(([, account]) => account.owner === program && (config.filters ?? []).every((filter) => passes(account, filter)))
        .map(([pubkey, account]) => ({ pubkey, account: encoded(account) })),
  });
  const getGenesisHash = () => ({ send: async () => options.genesis ?? DEVNET });
  return { getAccountInfo, getMultipleAccounts, getProgramAccounts, getGenesisHash } as unknown as Rpc<SolanaRpcApi>;
}
