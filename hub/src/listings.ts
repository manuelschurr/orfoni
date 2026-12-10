// What Claude Code lists, such as a folder's slash commands, kept by key. Requests share a listing while it runs and get its answer until it is keptMs old. After a failure the key lists again only once the failed listing's processes have ended, so it never has two listings at once.
export class Listings<T> {
	private readonly kept = new Map<string, { since: number; listed: Promise<T> }>();

	constructor(private readonly keptMs: number) {}

	// list reports the processes it starts through started, with a promise that settles once they have all ended.
	get(key: string, list: (started: (ended: Promise<void>) => void) => Promise<T>): Promise<T> {
		const kept = this.kept.get(key);
		if (kept && Date.now() - kept.since < this.keptMs) return kept.listed;
		let ended = Promise.resolve();
		const listed = list((processes) => (ended = processes));
		this.kept.set(key, { since: Date.now(), listed });
		listed.catch(() => {
			const forget = () => {
				if (this.kept.get(key)?.listed === listed) this.kept.delete(key);
			};
			void ended.then(forget, forget);
		});
		return listed;
	}
}
