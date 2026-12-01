#!/usr/bin/env node

const { program } = require('commander');
const { parseBranchName, extractJiraTicket, extractJiraTickets } = require('./src/branch-parser');
const { getCurrentVersion, getVersionFromGitTag, getHighestVersionTag, compareVersions, bumpVersion, updatePackageJson } = require('./src/version-bumper');
const { GiteaClient } = require('./src/gitea-client');
const { jiraFromEnv } = require('./src/jira-client');
const { getVersionFromFile, updateVersionFile } = require('./src/version-file');
const { computeVersionFromCommits } = require('./src/conventional');
const { generateChangelogEntry, prependToChangelog } = require('./src/changelog-generator');
const { execSync } = require('child_process');
const fs = require('fs');

program
  .name('branch-release')
  .description('Semantic versioning based on branch naming conventions')
  .version('1.0.0');

program
  .command('release')
  .description('Bump version based on current branch name')
  .option('--dry-run', 'Show what would happen without making changes')
  .option('--no-tag', 'Skip creating git tag')
  .option('--no-release', 'Skip creating Gitea release')
  .option('--no-package', 'Skip reading/writing package.json (version comes from the latest git tag)')
  .option('--version-file <path>', 'Read/write the version in this file (XML, JSON, or plain) instead of package.json')
  .option('--conventional', 'Compute the version from Conventional Commits since the last tag (cumulative, timeline order) instead of the branch name')
  .option('--sync-tags', 'Before tagging, if the computed version (or a higher one) already exists as a git tag, re-base the calculation on the highest existing tag')
  .action(async (options) => {
    try {
      // 1. Get current branch name
      const branchName = process.env.GITEA_REF_NAME || 
                         process.env.GITHUB_REF_NAME ||
                         execSync('git rev-parse --abbrev-ref HEAD').toString().trim();
      
      console.log(`📍 Current branch: ${branchName}`);

      // 2. Commit range since the last tag (used for version calc + changelog).
      let range = '';
      try {
        // stderr ignored: git prints a fatal when no tags exist yet
        const lastTag = execSync('git describe --tags --abbrev=0', { stdio: ['pipe', 'pipe', 'ignore'] }).toString().trim();
        range = `${lastTag}..HEAD`;
      } catch {
        range = ''; // no tags yet — consider all commits
      }

      // 3. Extract Jira ticket from the branch (optional)
      const jiraTicket = extractJiraTicket(branchName);
      if (jiraTicket) {
        console.log(`🎫 Jira ticket: ${jiraTicket}`);
      }

      // 4. Determine current version and compute the new one.
      //    --conventional: base = last tag, apply commit bumps cumulatively.
      //    Otherwise: base source is --version-file > --no-package (tags) > package.json,
      //    and the branch name decides the single bump.
      const versionFile = options.versionFile;
      let currentVersion;
      let newVersion;
      let recompute; // re-run the bump from a given base, preserving the active mode
      if (options.conventional) {
        currentVersion = getVersionFromGitTag();
        // Full messages (subject + body, for BREAKING CHANGE), oldest→newest.
        const raw = execSync(`git log ${range} --reverse --pretty=format:%B%x00`).toString();
        const messages = raw.split('\0').map((m) => m.trim()).filter(Boolean);
        recompute = (base) => computeVersionFromCommits(base, messages);
      } else {
        const bumpType = parseBranchName(branchName);
        console.log(`🔍 Detected bump type: ${bumpType}`);
        if (versionFile) {
          currentVersion = getVersionFromFile(versionFile);
        } else if (options.package === false) {
          currentVersion = getVersionFromGitTag();
        } else {
          currentVersion = getCurrentVersion();
        }
        recompute = (base) => bumpVersion(base, bumpType);
      }
      newVersion = recompute(currentVersion);
      console.log(`📦 Version bump: ${currentVersion} → ${newVersion}`);

      // Reconcile against existing tags: if the version file lags behind the tag
      // history (the computed version or a higher one already exists), re-base on
      // the highest existing tag so we never collide with an existing tag.
      if (options.syncTags) {
        const highest = getHighestVersionTag();
        if (highest && compareVersions(highest, currentVersion) >= 0) {
          currentVersion = highest;
          newVersion = recompute(highest);
          console.log(`🔁 Tags ahead of version file; recalculated from v${highest}: → ${newVersion}`);
        }
      }

      if (newVersion === currentVersion) {
        console.log('🏁 No version-affecting commits since the last tag — nothing to release.');
        return;
      }

      if (options.dryRun) {
        console.log('\n🏁 Dry run complete. No changes made.');
        return;
      }

      // 5. Write the new version back to its source file
      if (versionFile) {
        updateVersionFile(versionFile, newVersion);
        console.log(`✅ Updated ${versionFile} to ${newVersion}`);
      } else if (options.package !== false) {
        updatePackageJson(newVersion);
        console.log(`✅ Updated package.json to ${newVersion}`);
      }

      // 6. Generate and update changelog (commit subjects since last tag).
      const commits = execSync(`git log ${range} --pretty=format:%s`).toString().trim();
      const changelogEntry = await generateChangelogEntry(newVersion, branchName, jiraTicket, commits);
      prependToChangelog(changelogEntry);
      console.log('✅ Updated CHANGELOG.md');

      // 7. Commit changes. CI runners often have no git identity, so set one
      // for the commit + annotated tag (override via GIT_AUTHOR_NAME/EMAIL).
      const gitName = process.env.GIT_AUTHOR_NAME || 'branch-release';
      const gitEmail = process.env.GIT_AUTHOR_EMAIL || 'branch-release@users.noreply.github.com';
      const gitId = `-c user.name="${gitName}" -c user.email="${gitEmail}"`;
      const files = ['CHANGELOG.md'];
      if (versionFile) {
        files.unshift(`"${versionFile}"`);
      } else if (options.package !== false) {
        files.unshift('package.json');
        if (fs.existsSync('package-lock.json')) files.push('package-lock.json');
      }
      execSync(`git add ${files.join(' ')}`);
      execSync(`git ${gitId} commit -m "chore(release): v${newVersion} [skip ci]"`);
      console.log('✅ Committed version bump');

      // 8. Create git tag (annotated, so --follow-tags pushes it)
      const tagName = `v${newVersion}`;
      if (options.tag !== false) {
        execSync(`git ${gitId} tag -a ${tagName} -m "Release ${tagName}"`);
        console.log(`✅ Created tag: ${tagName}`);
      }

      // 9. Push branch + tags. origin is already authenticated — CI clones with
      // a token in the URL, locally the dev's own credentials apply.
      const pushArgs = options.tag !== false ? ' --follow-tags' : '';
      execSync(`git push origin HEAD${pushArgs}`, { stdio: 'inherit' });
      console.log('✅ Pushed to origin');

      // 10. Create Gitea release (if credentials provided; needs the tag pushed above)
      if (options.tag !== false && options.release !== false && process.env.GITEA_TOKEN) {
        const giteaUrl = process.env.GITEA_URL || 'https://gitea.example.com';
        const owner = process.env.REPO_OWNER;
        const repo = process.env.REPO_NAME;

        if (owner && repo) {
          const gitea = new GiteaClient(giteaUrl, process.env.GITEA_TOKEN);
          // Release body = changelog + unique Jira tickets from commit messages.
          const tickets = extractJiraTickets(commits);
          const releaseBody = tickets.length
            ? `${changelogEntry}\n### Jira tickets\n\n${tickets.map((t) => `- ${t}`).join('\n')}\n`
            : changelogEntry;
          await gitea.createRelease(
            owner,
            repo,
            tagName,
            `Release ${tagName}`,
            releaseBody
          );
        } else {
          console.warn('⚠️  Skipping Gitea release: REPO_OWNER and REPO_NAME not set');
        }
      }

      // 10. Stamp the version on the Jira ticket (optional)
      const jira = jiraFromEnv();
      if (jira && jiraTicket) {
        await jira.addLabel(jiraTicket, `v${newVersion}`);
      } else if (jiraTicket && !jira) {
        console.log('ℹ️  Jira not configured (set JIRA_URL, JIRA_EMAIL, JIRA_API_TOKEN), skipping label');
      }

      console.log('\n🎉 Release complete!');

    } catch (error) {
      console.error('❌ Error:', error.message);
      process.exit(1);
    }
  });

program.parse();