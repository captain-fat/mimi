// SPDX-License-Identifier: MIT
// Copyright (c) 2026 wangzhuo

//! Application update channel selection. The stable channel keeps using the
//! configured `/releases/latest` endpoint; the test channel resolves a public
//! release dynamically because GitHub has no “latest including prereleases”
//! download endpoint.

use std::sync::Arc;

use semver::Version;
use serde::{Deserialize, Serialize};
use tauri::{Manager, State, WebviewWindow};
use tauri_plugin_updater::{Update as TauriUpdate, UpdaterExt};
use url::Url;

use crate::state::AppState;

const RELEASES_API: &str = "https://api.github.com/repos/imi4u36d/mimi/releases";
const RELEASE_DOWNLOAD_BASE: &str = "https://github.com/imi4u36d/mimi/releases/download";
const RELEASE_PAGE_SIZE: usize = 100;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UpdateChannel {
    Test,
    Stable,
}

impl UpdateChannel {
    fn parse(value: &str) -> Result<Self, String> {
        match value {
            "test" => Ok(Self::Test),
            "stable" => Ok(Self::Stable),
            _ => Err(format!("unknown update channel: {value}")),
        }
    }
}

#[derive(Debug, Deserialize)]
struct GithubRelease {
    tag_name: String,
    #[serde(default)]
    draft: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateMetadata {
    pub rid: tauri::ResourceId,
    pub current_version: String,
    pub version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    pub raw_json: serde_json::Value,
}

/// Check the selected channel and return the same resource metadata shape as
/// `plugin:updater|check`, so the existing JS Update download/install pipeline
/// can be reused without weakening signature verification.
#[tauri::command]
pub async fn check_update(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    channel: String,
) -> Result<Option<UpdateMetadata>, String> {
    let channel = UpdateChannel::parse(&channel)?;
    let state = state.inner().clone();
    let mut builder = window.updater_builder();

    match channel {
        UpdateChannel::Stable => {
            // GitHub's latest endpoint excludes drafts and prereleases. Also
            // reject a prerelease semver if a release was mislabeled, so the
            // stable channel can never offer a dev build.
            builder = builder.version_comparator(|current, release| {
                stable_version_allowed(&release.version) && release.version > current
            });
        }
        UpdateChannel::Test => {
            let endpoint = test_update_endpoint(&state.http).await?;
            builder = builder
                .endpoints(vec![endpoint])
                .map_err(|error| error.to_string())?;
        }
    }

    let updater = builder.build().map_err(|error| error.to_string())?;
    let update = updater.check().await.map_err(|error| error.to_string())?;
    match update {
        Some(update) => update_metadata(&window, update).map(Some),
        None => Ok(None),
    }
}

fn update_metadata(window: &WebviewWindow, update: TauriUpdate) -> Result<UpdateMetadata, String> {
    let date = update
        .date
        .map(|date| date.format(&time::format_description::well_known::Rfc3339))
        .transpose()
        .map_err(|error| error.to_string())?;
    Ok(UpdateMetadata {
        current_version: update.current_version.clone(),
        version: update.version.clone(),
        date,
        body: update.body.clone(),
        raw_json: update.raw_json.clone(),
        rid: window.resources_table().add(update),
    })
}

async fn test_update_endpoint(client: &reqwest::Client) -> Result<Url, String> {
    let releases = fetch_releases(client).await?;
    let release = select_test_release(&releases)
        .ok_or_else(|| "no public application release was found".to_string())?;
    release_endpoint(&release.tag_name)
}

async fn fetch_releases(client: &reqwest::Client) -> Result<Vec<GithubRelease>, String> {
    let mut releases = Vec::new();
    let mut page = 1u32;
    loop {
        let query = [
            ("per_page", RELEASE_PAGE_SIZE.to_string()),
            ("page", page.to_string()),
        ];
        let mut batch = client
            .get(RELEASES_API)
            .header(reqwest::header::USER_AGENT, "mimi-updater")
            .header(reqwest::header::ACCEPT, "application/vnd.github+json")
            .query(&query)
            .send()
            .await
            .map_err(|error| format!("failed to list GitHub releases: {error}"))?
            .error_for_status()
            .map_err(|error| format!("failed to list GitHub releases: {error}"))?
            .json::<Vec<GithubRelease>>()
            .await
            .map_err(|error| format!("invalid GitHub releases response: {error}"))?;
        let count = batch.len();
        releases.append(&mut batch);
        if count < RELEASE_PAGE_SIZE {
            break;
        }
        page += 1;
    }
    Ok(releases)
}

/// Select the highest semantic version among public application releases. Both
/// stable and prerelease releases are valid in the test channel; drafts and
/// unrelated releases such as `packs` are not. A selected release without an
/// update manifest fails the check instead of silently installing an older one.
fn select_test_release(releases: &[GithubRelease]) -> Option<&GithubRelease> {
    releases
        .iter()
        .filter(|release| !release.draft)
        .filter_map(|release| {
            let version = release_version(release)?;
            Some((version, release))
        })
        .max_by(|(left, _), (right, _)| left.cmp(right))
        .map(|(_, release)| release)
}

fn release_version(release: &GithubRelease) -> Option<Version> {
    let version = release
        .tag_name
        .strip_prefix('v')
        .unwrap_or(release.tag_name.as_str());
    Version::parse(version).ok()
}

fn release_endpoint(tag: &str) -> Result<Url, String> {
    Url::parse(&format!("{RELEASE_DOWNLOAD_BASE}/{tag}/update.json"))
        .map_err(|error| error.to_string())
}

fn stable_version_allowed(version: &Version) -> bool {
    version.pre.is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release(tag: &str, draft: bool) -> GithubRelease {
        GithubRelease {
            tag_name: tag.to_string(),
            draft,
        }
    }

    #[test]
    fn test_channel_accepts_stable_dev_and_prerelease_versions() {
        for tag in ["v3.1.7", "v3.1.8-dev1", "v3.1.9-rc1"] {
            let releases = vec![release(tag, false)];
            assert_eq!(
                select_test_release(&releases).map(|release| release.tag_name.as_str()),
                Some(tag)
            );
        }
    }

    #[test]
    fn test_channel_selects_highest_version_and_skips_unusable_releases() {
        let releases = vec![
            release("v3.1.8-dev1", false),
            release("v9.0.0", true),
            release("packs", false),
            release("v3.1.7", false),
            release("v3.1.9-rc1", false),
        ];
        assert_eq!(
            select_test_release(&releases).map(|release| release.tag_name.as_str()),
            Some("v3.1.9-rc1")
        );
    }

    #[test]
    fn stable_channel_rejects_prerelease_versions() {
        assert!(stable_version_allowed(&Version::parse("3.1.7").unwrap()));
        assert!(!stable_version_allowed(
            &Version::parse("3.1.8-dev1").unwrap()
        ));
        assert!(!stable_version_allowed(
            &Version::parse("3.1.9-rc1").unwrap()
        ));
    }

    #[test]
    fn test_release_endpoint_uses_the_selected_tag() {
        assert_eq!(
            release_endpoint("v3.1.8-dev1").unwrap().as_str(),
            "https://github.com/imi4u36d/mimi/releases/download/v3.1.8-dev1/update.json"
        );
    }
}
