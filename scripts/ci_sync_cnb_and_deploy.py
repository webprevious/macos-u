#!/usr/bin/env python3
"""
GitHub Actions 自动发布同步脚本：
1. 将 release-assets/ 中的 Win / Mac M / Mac Intel 安装包并行上传至腾讯 CNB Release；
2. 校验无登录态公开直链可达；
3. 若配置了服务器 SSH Secrets，自动更新服务器下载页中的版本号与 3 端直链，并校验页面 HTTP 200。

所有敏感配置均通过环境变量（GitHub Actions Secrets）传入，仓库源码中不包含任何密钥或服务器地址。
"""

import concurrent.futures
import http.client
import json
import os
import re
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

CNB_ACCEPT = "application/vnd.cnb.api+json"


def cnb_request(method, url, token, payload=None):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Authorization": f"Bearer {token}", "Accept": CNB_ACCEPT}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read().decode("utf-8", "replace")
            return resp.status, (json.loads(raw) if raw.strip() else {})
    except urllib.error.HTTPError as e:
        return e.code, {"error": e.read().decode("utf-8", "replace")}


def find_installers(assets_dir):
    found = {"win": None, "mac-arm64": None, "mac-x64": None}
    for p in sorted(Path(assets_dir).iterdir()):
        if not p.is_file():
            continue
        low = p.name.lower()
        if low.endswith((".blockmap", ".yml", ".yaml")):
            continue
        if low.endswith(".exe"):
            if found["win"] is None or "setup" in low:
                found["win"] = p
        elif low.endswith((".dmg", ".pkg")):
            if "arm64" in low or "apple-silicon" in low:
                if found["mac-arm64"] is None or low.endswith(".dmg"):
                    found["mac-arm64"] = p
            elif "x64" in low or "intel" in low or "x86_64" in low:
                if found["mac-x64"] is None or low.endswith(".dmg"):
                    found["mac-x64"] = p
    return found


def stream_put_file(upload_url, file_path):
    parsed = urllib.parse.urlparse(upload_url)
    file_size = os.path.getsize(file_path)
    path_q = parsed.path + (f"?{parsed.query}" if parsed.query else "")
    conn = http.client.HTTPSConnection(
        parsed.hostname,
        parsed.port or 443,
        timeout=600,
        context=ssl.create_default_context(),
    )
    try:
        conn.putrequest("PUT", path_q)
        conn.putheader("Content-Length", str(file_size))
        conn.putheader("Content-Type", "application/octet-stream")
        conn.endheaders()
        with open(file_path, "rb") as f:
            while True:
                buf = f.read(1024 * 1024)
                if not buf:
                    break
                conn.send(buf)
        resp = conn.getresponse()
        body = resp.read().decode("utf-8", "replace")
        if resp.status not in (200, 201, 204):
            raise RuntimeError(f"PUT HTTP {resp.status}: {body[:300]}")
    finally:
        conn.close()


def upload_one_asset(api_base, web_base, repo, token, release_id, tag_name, key, file_path):
    name = file_path.name
    size = file_path.stat().st_size
    print(f"[CNB:{key}] 开始上传 {name} ({size / 1048576:.2f} MB)", flush=True)

    st, info = cnb_request(
        "POST",
        f"{api_base}/{repo}/-/releases/{release_id}/asset-upload-url",
        token,
        {"asset_name": name, "size": size, "overwrite": True},
    )
    if st not in (200, 201) or not info.get("upload_url"):
        raise RuntimeError(f"申请上传链接失败 (HTTP {st}): {info}")

    stream_put_file(info["upload_url"], file_path)

    vst, vdata = cnb_request("POST", info["verify_url"], token)
    if vst not in (200, 201, 204):
        raise RuntimeError(f"上传确认失败 (HTTP {vst}): {vdata}")

    direct_url = (
        f"{web_base}/{repo}/-/releases/download/"
        f"{urllib.parse.quote(tag_name, safe='')}/{urllib.parse.quote(name, safe='')}"
    )

    # 校验无登录态公开下载可达
    req = urllib.request.Request(
        direct_url, headers={"User-Agent": "Mozilla/5.0", "Range": "bytes=0-0"}
    )
    with urllib.request.urlopen(req, timeout=30) as chk:
        if chk.status not in (200, 206):
            raise RuntimeError(f"公开直链校验失败 (HTTP {chk.status}): {direct_url}")

    print(f"[CNB:{key}] 上传并校验成功: {direct_url}", flush=True)
    return key, direct_url


def patch_html(html, version_label, url_map):
    updated = re.sub(
        r'(<span\b[^>]*\bdata-app-version\b[^>]*>)([^<]*)(</span>)',
        lambda m: f"{m.group(1)}{version_label}{m.group(3)}",
        html,
    )
    for key, new_url in url_map.items():
        if not new_url:
            continue
        pattern = re.compile(
            rf'(<a\b[^>]*\bdata-download="{re.escape(key)}"[^>]*\bhref=")([^"]*)(")'
        )
        updated, count = pattern.subn(
            lambda m: f"{m.group(1)}{new_url}{m.group(3)}", updated
        )
        if count == 0:
            raise RuntimeError(f'远程下载页缺少 data-download="{key}" 标记，无法自动替换')
        print(f"[PAGE] 已替换 {key} 下载链接 ({count} 处) -> {new_url}", flush=True)
    return updated


def update_remote_download_page(version_label, url_map):
    host = os.environ.get("DEPLOY_HOST", "").strip()
    user = os.environ.get("DEPLOY_USER", "root").strip() or "root"
    password = os.environ.get("DEPLOY_PASSWORD", "").strip()
    port = int(os.environ.get("DEPLOY_PORT", "22").strip() or "22")
    remote_index = (
        os.environ.get("DEPLOY_REMOTE_INDEX", "/opt/www/html/macos/index.html").strip()
        or "/opt/www/html/macos/index.html"
    )
    verify_url = os.environ.get("DEPLOY_VERIFY_URL", "").strip()

    if not (host and password):
        print(
            "[DEPLOY] 未配置 DEPLOY_HOST / DEPLOY_PASSWORD，已跳过下载页自动更新（CNB 上传已完成）。",
            flush=True,
        )
        return

    import paramiko

    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(host, port=port, username=user, password=password, timeout=20)
    try:
        sftp = ssh.open_sftp()
        with sftp.open(remote_index, "r") as rf:
            original_html = rf.read().decode("utf-8")

        new_html = patch_html(original_html, version_label, url_map)
        tmp_path = remote_index + ".tmp"
        with sftp.open(tmp_path, "w") as wf:
            wf.write(new_html.encode("utf-8"))
        sftp.chmod(tmp_path, 0o644)
        sftp.posix_rename(tmp_path, remote_index)
        sftp.close()
    finally:
        ssh.close()

    check_url = verify_url or f"http://{host}/macos"
    with urllib.request.urlopen(check_url, timeout=20) as resp:
        body = resp.read().decode("utf-8", "replace")
        if resp.status != 200 or version_label not in body:
            raise RuntimeError(f"下载页上线校验失败: HTTP {resp.status}")
        for k, u in url_map.items():
            if u and u not in body:
                raise RuntimeError(f"下载页上线校验失败，未找到 {k} 新链接")
    print(f"[DEPLOY] 下载页已自动更新并校验通过: {check_url} ({version_label})", flush=True)


def main():
    cnb_token = os.environ.get("CNB_TOKEN", "").strip()
    cnb_repo = os.environ.get("CNB_REPO", "").strip()
    tag_name = os.environ.get("TAG_NAME", "").strip()
    assets_dir = os.environ.get("ASSETS_DIR", "release-assets").strip()
    notes_file = os.environ.get("NOTES_FILE", "release-notes.md").strip()

    if not (cnb_token and cnb_repo):
        print(
            "[CNB] 未配置 CNB_TOKEN 或 CNB_REPO Secret，已跳过 CNB 自动同步。",
            flush=True,
        )
        return

    if not tag_name:
        raise RuntimeError("缺少 TAG_NAME 环境变量")

    installers = find_installers(assets_dir)
    if not any(installers.values()):
        raise RuntimeError(f"在 {assets_dir} 中未找到可上传的安装包文件")
    print(
        "[CNB] 待上传安装包:",
        {k: (v.name if v else None) for k, v in installers.items()},
        flush=True,
    )

    api_base = os.environ.get("CNB_API_BASE", "https://api.cnb.cool").rstrip("/")
    web_base = os.environ.get("CNB_WEB_BASE", "https://cnb.cool").rstrip("/")
    body = (
        Path(notes_file).read_text(encoding="utf-8")
        if Path(notes_file).is_file()
        else f"小果Mac启动盘 {tag_name} 官方安装包发布。"
    )

    tag_enc = urllib.parse.quote(tag_name, safe="")
    st, rel = cnb_request("GET", f"{api_base}/{cnb_repo}/-/releases/tags/{tag_enc}", cnb_token)
    if st != 200 or not rel.get("id"):
        st, rel = cnb_request(
            "POST",
            f"{api_base}/{cnb_repo}/-/releases",
            cnb_token,
            {
                "tag_name": tag_name,
                "target_commitish": "main",
                "name": f"小果Mac启动盘 {tag_name}",
                "body": body,
                "draft": False,
                "prerelease": False,
                "make_latest": "true",
            },
        )
        if st not in (200, 201) or not rel.get("id"):
            raise RuntimeError(f"创建 CNB Release 失败 (HTTP {st}): {rel}")
    release_id = rel["id"]
    print(f"[CNB] Release {tag_name} 就绪 (id={release_id})", flush=True)

    uploaded_urls = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as ex:
        futs = [
            ex.submit(
                upload_one_asset,
                api_base,
                web_base,
                cnb_repo,
                cnb_token,
                release_id,
                tag_name,
                k,
                fpath,
            )
            for k, fpath in installers.items()
            if fpath
        ]
        for fut in concurrent.futures.as_completed(futs):
            k, u = fut.result()
            uploaded_urls[k] = u

    update_remote_download_page(tag_name, uploaded_urls)
    print(
        "[DONE] CNB 同步与下载页更新完成:",
        json.dumps({"tag": tag_name, "urls": uploaded_urls}, ensure_ascii=False),
        flush=True,
    )


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
        sys.exit(1)
