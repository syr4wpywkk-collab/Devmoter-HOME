import { createHash } from "node:crypto";
import type { ApplicationManifest } from "../../../../packages/wrapper-contracts/src/index.ts";
import type { FileMap } from "./common.ts";
import { IPA_BUILD_TARGETS } from "../ios/build-targets.ts";

export const IOS_DEPLOYMENT_TARGET = "15.0";

const swift = (value: string) => JSON.stringify(value);
const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Deterministic 24-hex object ids for project.pbxproj. */
function oid(seed: string, key: string): string {
  return createHash("sha256").update(`${seed}:${key}`).digest("hex").slice(0, 24).toUpperCase();
}

export function iosProductName(id: string): string {
  return id.split("-").filter(Boolean).map((p) => p[0].toUpperCase() + p.slice(1)).join("");
}

export function iosBundleId(id: string): string {
  return `dev.devmoter.wrapper.${id}`;
}

/**
 * Xcode project (UIKit + WKWebView, no third-party code), generated on any OS.
 * Remote content is untrusted: no script message handlers, no file access, navigation outside the
 * allowed origins is cancelled (and optionally opened in Safari), permission prompts are denied.
 */
export function iosProject(manifest: ApplicationManifest): FileMap {
  const dir = "mobile/ios";
  const product = iosProductName(manifest.id);
  const bundleId = iosBundleId(manifest.id);
  const origins = manifest.network.allowedOrigins;
  const httpHosts = [...new Set(origins.filter((o) => o.startsWith("http://")).map((o) => new URL(o).hostname))];
  const id = (k: string) => oid(manifest.id, k);
  const I = {
    project: id("project"), mainGroup: id("mainGroup"), appGroup: id("appGroup"), productsGroup: id("productsGroup"),
    appRef: id("appRef"), delegateRef: id("delegateRef"), controllerRef: id("controllerRef"), plistRef: id("plistRef"),
    delegateBuild: id("delegateBuild"), controllerBuild: id("controllerBuild"),
    target: id("target"), sources: id("sources"), frameworks: id("frameworks"), resources: id("resources"),
    projectConfigs: id("projectConfigs"), targetConfigs: id("targetConfigs"),
    projectDebug: id("projectDebug"), projectRelease: id("projectRelease"), targetDebug: id("targetDebug"), targetRelease: id("targetRelease")
  };
  const targetSettings = (debug: boolean) => `
				CODE_SIGN_STYLE = Automatic;
				CURRENT_PROJECT_VERSION = 1;
				GENERATE_INFOPLIST_FILE = NO;
				INFOPLIST_FILE = ${product}/Info.plist;
				IPHONEOS_DEPLOYMENT_TARGET = ${IOS_DEPLOYMENT_TARGET};
				LD_RUNPATH_SEARCH_PATHS = "$(inherited) @executable_path/Frameworks";
				MARKETING_VERSION = ${manifest.version};
				PRODUCT_BUNDLE_IDENTIFIER = ${bundleId};
				PRODUCT_NAME = "$(TARGET_NAME)";
				SDKROOT = iphoneos;
				SWIFT_VERSION = 5.0;
				TARGETED_DEVICE_FAMILY = "1,2";${debug ? "\n				SWIFT_OPTIMIZATION_LEVEL = \"-Onone\";" : ""}`;
  const projectSettings = (debug: boolean) => `
				ALWAYS_SEARCH_USER_PATHS = NO;
				CLANG_ENABLE_MODULES = YES;
				ENABLE_STRICT_OBJC_MSGSEND = YES;
				IPHONEOS_DEPLOYMENT_TARGET = ${IOS_DEPLOYMENT_TARGET};
				SDKROOT = iphoneos;
				SWIFT_COMPILATION_MODE = ${debug ? "singlefile" : "wholemodule"};${debug ? "\n				DEBUG_INFORMATION_FORMAT = dwarf;\n				ONLY_ACTIVE_ARCH = YES;" : "\n				VALIDATE_PRODUCT = YES;"}`;

  const pbxproj = `// !$*UTF8*$!
{
	archiveVersion = 1;
	classes = {
	};
	objectVersion = 56;
	objects = {

/* Begin PBXBuildFile section */
		${I.delegateBuild} /* AppDelegate.swift in Sources */ = {isa = PBXBuildFile; fileRef = ${I.delegateRef} /* AppDelegate.swift */; };
		${I.controllerBuild} /* WebViewController.swift in Sources */ = {isa = PBXBuildFile; fileRef = ${I.controllerRef} /* WebViewController.swift */; };
/* End PBXBuildFile section */

/* Begin PBXFileReference section */
		${I.appRef} /* ${product}.app */ = {isa = PBXFileReference; explicitFileType = wrapper.application; includeInIndex = 0; path = ${product}.app; sourceTree = BUILT_PRODUCTS_DIR; };
		${I.delegateRef} /* AppDelegate.swift */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = AppDelegate.swift; sourceTree = "<group>"; };
		${I.controllerRef} /* WebViewController.swift */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = WebViewController.swift; sourceTree = "<group>"; };
		${I.plistRef} /* Info.plist */ = {isa = PBXFileReference; lastKnownFileType = text.plist.xml; path = Info.plist; sourceTree = "<group>"; };
/* End PBXFileReference section */

/* Begin PBXFrameworksBuildPhase section */
		${I.frameworks} /* Frameworks */ = {
			isa = PBXFrameworksBuildPhase;
			buildActionMask = 2147483647;
			files = (
			);
			runOnlyForDeploymentPostprocessing = 0;
		};
/* End PBXFrameworksBuildPhase section */

/* Begin PBXGroup section */
		${I.mainGroup} = {
			isa = PBXGroup;
			children = (
				${I.appGroup} /* ${product} */,
				${I.productsGroup} /* Products */,
			);
			sourceTree = "<group>";
		};
		${I.appGroup} /* ${product} */ = {
			isa = PBXGroup;
			children = (
				${I.delegateRef} /* AppDelegate.swift */,
				${I.controllerRef} /* WebViewController.swift */,
				${I.plistRef} /* Info.plist */,
			);
			path = ${product};
			sourceTree = "<group>";
		};
		${I.productsGroup} /* Products */ = {
			isa = PBXGroup;
			children = (
				${I.appRef} /* ${product}.app */,
			);
			name = Products;
			sourceTree = "<group>";
		};
/* End PBXGroup section */

/* Begin PBXNativeTarget section */
		${I.target} /* ${product} */ = {
			isa = PBXNativeTarget;
			buildConfigurationList = ${I.targetConfigs} /* Build configuration list for PBXNativeTarget "${product}" */;
			buildPhases = (
				${I.sources} /* Sources */,
				${I.frameworks} /* Frameworks */,
				${I.resources} /* Resources */,
			);
			buildRules = (
			);
			dependencies = (
			);
			name = ${product};
			productName = ${product};
			productReference = ${I.appRef} /* ${product}.app */;
			productType = "com.apple.product-type.application";
		};
/* End PBXNativeTarget section */

/* Begin PBXProject section */
		${I.project} /* Project object */ = {
			isa = PBXProject;
			attributes = {
				BuildIndependentTargetsInParallel = 1;
				LastSwiftUpdateCheck = 1500;
				LastUpgradeCheck = 1500;
			};
			buildConfigurationList = ${I.projectConfigs} /* Build configuration list for PBXProject "${product}" */;
			compatibilityVersion = "Xcode 14.0";
			developmentRegion = ja;
			hasScannedForEncodings = 0;
			knownRegions = (
				ja,
				en,
				Base,
			);
			mainGroup = ${I.mainGroup};
			productRefGroup = ${I.productsGroup} /* Products */;
			projectDirPath = "";
			projectRoot = "";
			targets = (
				${I.target} /* ${product} */,
			);
		};
/* End PBXProject section */

/* Begin PBXResourcesBuildPhase section */
		${I.resources} /* Resources */ = {
			isa = PBXResourcesBuildPhase;
			buildActionMask = 2147483647;
			files = (
			);
			runOnlyForDeploymentPostprocessing = 0;
		};
/* End PBXResourcesBuildPhase section */

/* Begin PBXSourcesBuildPhase section */
		${I.sources} /* Sources */ = {
			isa = PBXSourcesBuildPhase;
			buildActionMask = 2147483647;
			files = (
				${I.delegateBuild} /* AppDelegate.swift in Sources */,
				${I.controllerBuild} /* WebViewController.swift in Sources */,
			);
			runOnlyForDeploymentPostprocessing = 0;
		};
/* End PBXSourcesBuildPhase section */

/* Begin XCBuildConfiguration section */
		${I.projectDebug} /* Debug */ = {
			isa = XCBuildConfiguration;
			buildSettings = {${projectSettings(true)}
			};
			name = Debug;
		};
		${I.projectRelease} /* Release */ = {
			isa = XCBuildConfiguration;
			buildSettings = {${projectSettings(false)}
			};
			name = Release;
		};
		${I.targetDebug} /* Debug */ = {
			isa = XCBuildConfiguration;
			buildSettings = {${targetSettings(true)}
			};
			name = Debug;
		};
		${I.targetRelease} /* Release */ = {
			isa = XCBuildConfiguration;
			buildSettings = {${targetSettings(false)}
			};
			name = Release;
		};
/* End XCBuildConfiguration section */

/* Begin XCConfigurationList section */
		${I.projectConfigs} /* Build configuration list for PBXProject "${product}" */ = {
			isa = XCConfigurationList;
			buildConfigurations = (
				${I.projectDebug} /* Debug */,
				${I.projectRelease} /* Release */,
			);
			defaultConfigurationIsVisible = 0;
			defaultConfigurationName = Release;
		};
		${I.targetConfigs} /* Build configuration list for PBXNativeTarget "${product}" */ = {
			isa = XCConfigurationList;
			buildConfigurations = (
				${I.targetDebug} /* Debug */,
				${I.targetRelease} /* Release */,
			);
			defaultConfigurationIsVisible = 0;
			defaultConfigurationName = Release;
		};
/* End XCConfigurationList section */
	};
	rootObject = ${I.project} /* Project object */;
}
`;

  const scheme = `<?xml version="1.0" encoding="UTF-8"?>
<Scheme LastUpgradeVersion = "1500" version = "1.7">
   <BuildAction parallelizeBuildables = "YES" buildImplicitDependencies = "YES">
      <BuildActionEntries>
         <BuildActionEntry buildForTesting = "YES" buildForRunning = "YES" buildForProfiling = "YES" buildForArchiving = "YES" buildForAnalyzing = "YES">
            <BuildableReference BuildableIdentifier = "primary" BlueprintIdentifier = "${I.target}" BuildableName = "${product}.app" BlueprintName = "${product}" ReferencedContainer = "container:${product}.xcodeproj">
            </BuildableReference>
         </BuildActionEntry>
      </BuildActionEntries>
   </BuildAction>
   <LaunchAction buildConfiguration = "Debug" selectedDebuggerIdentifier = "Xcode.DebuggerFoundation.Debugger.LLDB" selectedLauncherIdentifier = "Xcode.DebuggerFoundation.Launcher.LLDB" launchStyle = "0" useCustomWorkingDirectory = "NO" ignoresPersistentStateOnLaunch = "NO" debugDocumentVersioning = "YES" debugServiceExtension = "internal" allowLocationSimulation = "YES">
      <BuildableProductRunnable runnableDebuggingMode = "0">
         <BuildableReference BuildableIdentifier = "primary" BlueprintIdentifier = "${I.target}" BuildableName = "${product}.app" BlueprintName = "${product}" ReferencedContainer = "container:${product}.xcodeproj">
         </BuildableReference>
      </BuildableProductRunnable>
   </LaunchAction>
   <ArchiveAction buildConfiguration = "Release" revealArchiveInOrganizer = "YES">
   </ArchiveAction>
</Scheme>
`;

  const ats = httpHosts.length
    ? `	<key>NSAppTransportSecurity</key>
	<dict>
		<key>NSExceptionDomains</key>
		<dict>
${httpHosts.map((h) => `			<key>${xml(h)}</key>\n			<dict>\n				<key>NSExceptionAllowsInsecureHTTPLoads</key>\n				<true/>\n			</dict>`).join("\n")}
		</dict>
	</dict>
`
    : "";
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleDevelopmentRegion</key>
	<string>ja</string>
	<key>CFBundleDisplayName</key>
	<string>${xml(manifest.name)}</string>
	<key>CFBundleExecutable</key>
	<string>$(EXECUTABLE_NAME)</string>
	<key>CFBundleIdentifier</key>
	<string>$(PRODUCT_BUNDLE_IDENTIFIER)</string>
	<key>CFBundleInfoDictionaryVersion</key>
	<string>6.0</string>
	<key>CFBundleName</key>
	<string>$(PRODUCT_NAME)</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
	<key>CFBundleShortVersionString</key>
	<string>$(MARKETING_VERSION)</string>
	<key>CFBundleVersion</key>
	<string>$(CURRENT_PROJECT_VERSION)</string>
	<key>LSRequiresIPhoneOS</key>
	<true/>
	<key>UILaunchScreen</key>
	<dict/>
	<key>UIRequiredDeviceCapabilities</key>
	<array>
		<string>arm64</string>
	</array>
	<key>UISupportedInterfaceOrientations</key>
	<array>
		<string>UIInterfaceOrientationPortrait</string>
		<string>UIInterfaceOrientationLandscapeLeft</string>
		<string>UIInterfaceOrientationLandscapeRight</string>
	</array>
${ats}</dict>
</plist>
`;

  const delegate = `// Generated by DevMoter Wrapper.
import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        let window = UIWindow(frame: UIScreen.main.bounds)
        window.rootViewController = WebViewController()
        window.makeKeyAndVisible()
        self.window = window
        return true
    }
}
`;

  const controller = `// Generated by DevMoter Wrapper. The page shown here is untrusted remote content.
import UIKit
import WebKit

final class WebViewController: UIViewController, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    static let startURL = URL(string: ${swift(manifest.target.url ?? "")})!
    static let allowedOrigins: Set<String> = [${origins.map(swift).join(", ")}]
    static let openExternal = ${manifest.ui.externalLinks === "open-browser"}
    static let allowDownloads = ${manifest.ui.downloads === "allow"}

    private var webView: WKWebView!
    private var downloadDestination: URL?

    static func allowedBlob(_ url: URL) -> Bool {
        guard url.scheme == "blob", let inner = URL(string: String(url.absoluteString.dropFirst(5))) else { return false }
        return allowed(inner)
    }

    static func origin(of url: URL) -> String? {
        guard let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http", let host = url.host?.lowercased() else { return nil }
        let isDefault = url.port == nil || (scheme == "https" && url.port == 443) || (scheme == "http" && url.port == 80)
        return "\\(scheme)://\\(host)" + (isDefault ? "" : ":\\(url.port!)")
    }

    static func allowed(_ url: URL) -> Bool {
        guard let origin = origin(of: url) else { return false }
        return allowedOrigins.contains(origin)
    }

    override func loadView() {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        view = webView
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        webView.load(URLRequest(url: Self.startURL))
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { return decisionHandler(.cancel) }
        // blob: files created by an allowed page (blob:https://host/uuid) may be downloaded when downloads are allowed.
        if Self.allowedBlob(url) {
            return decisionHandler(Self.allowDownloads && navigationAction.shouldPerformDownload ? .download : (navigationAction.shouldPerformDownload ? .cancel : .allow))
        }
        if Self.allowed(url) { return decisionHandler(navigationAction.shouldPerformDownload ? (Self.allowDownloads ? .download : .cancel) : .allow) }
        if navigationAction.targetFrame?.isMainFrame != false, Self.openExternal, Self.origin(of: url) != nil {
            UIApplication.shared.open(url)
        }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let disposition = (navigationResponse.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")?.lowercased() ?? ""
        if navigationResponse.canShowMIMEType && !disposition.hasPrefix("attachment") { return decisionHandler(.allow) }
        decisionHandler(Self.allowDownloads ? .download : .cancel)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }

    // Downloads (only when allowed) land in the app's temporary directory and are offered through the share sheet.
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let name = (suggestedFilename as NSString).lastPathComponent
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + "-" + (name.isEmpty ? "download" : name))
        downloadDestination = url
        completionHandler(url)
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let url = downloadDestination else { return }
        let share = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        share.popoverPresentationController?.sourceView = view
        present(share, animated: true)
    }

    // target=_blank: never open a second web view.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            if Self.allowed(url) || Self.allowedBlob(url) { webView.load(navigationAction.request) }
            else if Self.openExternal, Self.origin(of: url) != nil { UIApplication.shared.open(url) }
        }
        return nil
    }

    @available(iOS 15.0, *)
    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(.deny)
    }
}
`;

  const files: FileMap = {
    [`${dir}/${product}.xcodeproj/project.pbxproj`]: pbxproj,
    [`${dir}/${product}.xcodeproj/xcshareddata/xcschemes/${product}.xcscheme`]: scheme,
    [`${dir}/${product}/Info.plist`]: plist,
    [`${dir}/${product}/AppDelegate.swift`]: delegate,
    [`${dir}/${product}/WebViewController.swift`]: controller
  };
  for (const target of IPA_BUILD_TARGETS) Object.assign(files, target.files({ dir, product }));
  files[`${dir}/BUILD.md`] = `# iOS（Xcode プロジェクト / IPA）

Wrapper はこの Xcode プロジェクトを Linux 上で生成します。IPA のビルドには macOS と Xcode が必要なため、次のビルド先から選びます（どれも同じ \`ci/build-ipa.sh\` を実行します）。

${IPA_BUILD_TARGETS.map((t) => `- **${t.label}**: ${t.instructions}`).join("\n")}

既定では **署名なしの IPA**（\`CODE_SIGNING_ALLOWED=NO\`、\`Payload/${product}.app\` を zip）を作ります。SideStore / AltStore などで端末側で署名してインストールできます。App Store / TestFlight 配布には Apple Developer の証明書とプロビジョニングプロファイルで署名し直してください（鍵はリポジトリに入れないこと）。

- バンドル ID: \`${bundleId}\`、iOS ${IOS_DEPLOYMENT_TARGET} 以上、UIKit + WKWebView（サードパーティのコードなし）。
- セキュリティ: スクリプトメッセージハンドラーなし、許可オリジン以外への遷移はキャンセル（設定により Safari で開く）、カメラ・マイクの要求は拒否、新しいウィンドウは開かない。HTTP は許可した http:// ホストだけ ATS 例外にしています。
`;
  return files;
}
