import ccxt from "ccxt";

/** True only for ids on ccxt's official exchange list, not for other ccxt exports such as `sleep`. */
export function isCcxtExchangeId(id: string): boolean {
	return (ccxt.exchanges as readonly string[]).includes(id);
}
