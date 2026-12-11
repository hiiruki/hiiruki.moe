import { execSync } from "node:child_process";

export interface ChangedFile {
	path: string;
	insertions: number;
	deletions: number;
}

function readCommitInfo() {
	const info = {
		commitHash: "unknown",
		commitTimestamp: "",
		commitMessage: "No latest commit found.",
		commitAuthor: "Unknown",
		commitBranch: "main",
		commitDateDetailed: "",
		commitTimeAgo: "",
		commitUnixTimestamp: "0",
		totalFilesChanged: 0,
		totalInsertions: 0,
		totalDeletions: 0,
		totalLines: 0,
		changedFiles: [] as ChangedFile[],
	};

	try {
		info.commitHash = execSync("git rev-parse --short HEAD").toString().trim();
		info.commitTimestamp = execSync(
			"git show -s --format=%cd --date=format:'%Y-%m-%d %H:%M' HEAD",
		)
			.toString()
			.trim();

		info.commitMessage = execSync("git log -1 --pretty=%B").toString().trim();
		info.commitAuthor = execSync("git log -1 --pretty=%an").toString().trim();
		info.commitBranch =
			import.meta.env.CF_PAGES_BRANCH ||
			execSync("git rev-parse --abbrev-ref HEAD").toString().trim();

		// e.g. "Mar 7, 2026, 01:51 PM GMT+7"
		info.commitDateDetailed = execSync(
			"git log -1 --pretty='%cd' --date=format:'%b %e, %Y, %I:%M %p GMT+7'",
		)
			.toString()
			.trim();

		// e.g. "1 week ago"
		info.commitTimeAgo = execSync("git log -1 --pretty=%ar").toString().trim();
		info.commitUnixTimestamp = execSync("git log -1 --pretty=%ct").toString().trim();

		// Ensure we have at least 2 commits locally for accurate stats in shallow clones (like Cloudflare Pages)
		try {
			const isShallow =
				execSync("git rev-parse --is-shallow-repository").toString().trim() === "true";
			if (isShallow) {
				execSync("git fetch --depth=2", { stdio: "ignore" });
			}
		} catch {
			// Ignore if fetching fails
		}

		// Get numstat without the commit message headers to calculate changed files and lines
		const numstatRaw = execSync('git show --numstat --format="" HEAD').toString().trim();
		for (const line of numstatRaw ? numstatRaw.split("\n") : []) {
			const [insRaw = "", delRaw = "", file] = line.split("\t");
			if (file === undefined) continue;
			const insertions = Number.parseInt(insRaw, 10) || 0;
			const deletions = Number.parseInt(delRaw, 10) || 0;

			info.totalInsertions += insertions;
			info.totalDeletions += deletions;
			info.totalFilesChanged += 1;
			info.totalLines += insertions + deletions;
			info.changedFiles.push({ path: file, insertions, deletions });
		}
	} catch {
		// Fallback to defaults if git is unavailable
	}

	return info;
}

// Evaluated once per build instead of once per rendered page (the footer is on every page).
export const gitCommitInfo = readCommitInfo();
