# Truth Benchmark Public · Windows x64

## Windows x64 · CMD

설치할 폴더만 바꾸고 명령 프롬프트에서 실행하세요. 처음 설치할 때는 새 폴더를 지정합니다.

```bat
curl.exe -fsSL "https://github.com/yunjingyu/TruthBenchmark/releases/latest/download/Install.cmd" -o "%TEMP%\TruthInstall.cmd" && "%TEMP%\TruthInstall.cmd" "D:\Tools\Truth Benchmark"
```

[최신 릴리스](https://github.com/yunjingyu/TruthBenchmark/releases/latest)에서 설치 EXE나 포터블 ZIP을 직접 받을 수도 있습니다. 자동 업데이트는 프로젝트 홈에서 앱을 종료할 때 적용합니다.

## 설치

- 명령은 공식 저장소의 최신 정식 릴리스에서 `Install.cmd`를 내려받고 실행합니다. 최초 스크립트는 GitHub HTTPS 배포를 신뢰합니다. 내용을 먼저 확인하려면 [설치 스크립트](../scripts/install.ps1.in)와 [CMD 진입점](../scripts/install-public.cmd.in)을 참고하세요.
- 설치 도구는 `latest.json`의 서명을 내장 공개키로 확인하고 지정 버전의 EXE를 받아 크기와 SHA-256이 일치할 때만 설치합니다. ZIP, 관리자 권한, 별도로 설치한 Python은 필요하지 않습니다. 설치가 끝나면 시작 메뉴에서 실행하세요.
- `Install.cmd`만 받아서 더블클릭하면 폴더를 물어봅니다. 기본 경로는 `%LOCALAPPDATA%\Programs\Truth Benchmark Public`입니다. 포터블판은 ZIP을 새 폴더에 풀고 `resources` 옆의 `truth-benchmark.exe`를 실행하세요. WebView2가 필요합니다.
- 프로젝트, 채점 기록과 문제집은 설치 폴더 밖의 `%LOCALAPPDATA%\io.bairedon.truthbench.public`에 있습니다. 설치판과 포터블판은 같은 Windows 계정의 공개판 기록을 공유합니다. 첫 실행에 [문제집과 채점기](packs.md)를 준비하고 [영상](video.md)이 필요할 때만 FFmpeg를 받습니다.

## 업데이트

프로젝트 홈의 **© 2026 BaireDon**에서 자동 업데이트를 끄거나 즉시 확인할 수 있습니다. 1.3.3부터 공개판에서 기본으로 켜져 있습니다. 구버전에는 자동 조회 기능이 없어 한 번은 새 배포판을 설치해야 합니다.

1. 홈에서 유휴 상태일 때 하루 한 번 최신 버전을 조회합니다. 실패하면 30분 뒤 다시 시도합니다. 서버 설정과 벤치 응답은 전송하지 않습니다.
2. 새 버전은 백그라운드에서 받습니다. 공개키로 검증한 릴리스 정보와 다운로드한 파일의 크기·해시가 맞아야 준비 완료로 표시됩니다.
3. 준비된 업데이트는 홈에서 정상 종료하면 설치합니다. 지금 설치를 선택하면 설치 후 앱을 다시 엽니다. 벤치마크나 영상 저장이 진행되는 동안 강제로 종료하지 않습니다.
4. 설치판은 원래 폴더에서 NSIS로 업데이트합니다. 포터블판은 기존 폴더의 해당 파일을 백업한 뒤 교체하며 오류 시 복구를 시도합니다. 실패한 버전은 자동 재설치하지 않습니다. 다음 실행에서 오류를 보고 다시 시도할 수 있습니다.

## 배포자

- 앱 소스는 [MIT](../LICENSE)입니다. [구성 요소와 데이터](distribution.md)에는 각각의 조건이 적용됩니다. 공개 저장소에는 깨끗한 소스 ZIP의 내용만 사용하세요. [기여 안내](../CONTRIBUTING.md) · [보안](../SECURITY.md)
- `build-public.cmd`는 기여자용 일반 빌드입니다. `build-release.cmd`는 배포자 PC에서 실행하는 서명 포함 빌드입니다. 서명할 소스를 먼저 검토하고 버전, 릴리스 태그, 공개키를 확인하세요. 자동 업로드는 하지 않습니다.
- 최초 키 등록 명령은 `powershell -NoProfile -File scripts\sign-release.ps1 -Repo yunjingyu/TruthBenchmark -PublicKey "%CD%\update-key.json" -Initialize`입니다. 기존 배포자는 등록을 반복할 필요가 없습니다. 포크는 GitHub 주소와 키 쌍을 별도로 준비하세요. 기존 공개키에 대응하는 개인키가 없으면 배포 빌드가 멈춥니다.
- RSA-3072 서명키는 Windows 사용자 계정으로 DPAPI 암호화한 뒤 `%LOCALAPPDATA%\TruthBenchmarkPublisher`에 보관합니다. 키 보호 및 Windows 사용자 프로필 복구 수단을 확보하세요. 개인키를 잃으면 현재 공개키로 다음 업데이트를 배포할 수 없습니다. 이 서명은 Windows Authenticode와 별개입니다.
- [GitHub Releases](https://docs.github.com/en/repositories/releasing-projects-on-github/linking-to-releases)에 `v1.3.3`처럼 앱 버전 앞에 v를 붙여 태그를 만드세요. 서명 빌드의 `artifacts/Truth-Benchmark-1.3.3-windows-x64` 폴더에서 EXE, 포터블 ZIP, Install.cmd, install.ps1, latest.json, SHA256SUMS, README.txt, 공개 소스 ZIP을 파일명 그대로 한 릴리스에 첨부합니다. 모든 파일을 올린 다음 최신 정식 버전으로 공개하세요. 기존 버전의 파일을 바꾸지 마세요.
- 공개 전에 `powershell -NoProfile -File install.ps1 -VerifyRelease "%CD%"`를 배포 폴더 안에서 실행하면 네트워크와 설치 없이 서명과 두 배포 파일을 검증합니다. 서명 빌드에도 이 검사가 포함됩니다.

## 개인용 업데이트 · 1.4.0

프로젝트 홈 하단의 업데이트에서 확인·다운로드·재시작을 선택합니다. 개인용 1.4.0부터 공개판과 같은 서명 피드를 사용합니다. 개인용은 설치 폴더의 .truth-personal-v1 표시를 유지하고 검증된 ZIP 안의 실행 파일만 교체합니다. 기존 데이터 경로, 문제집과 로컬 채점기, 인코더 및 저장 기록은 그대로 둡니다. 이전에 업데이트 기능이 없던 개인용 빌드는 최초 한 번 직접 교체해야 합니다.
