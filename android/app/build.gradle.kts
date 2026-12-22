import java.net.NetworkInterface
import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

// Push notifications are optional (docs/push.md): FCM (firebase-messaging,
// which brings Google Play services) is compiled in only when the project
// declares the PUSH capability in repobot.deploy.json, so a project without
// push neither downloads nor dexes it. src/push/ holds the FCM code and its
// manifest entries; src/pushOff/ the stand-in that reports push unavailable.
// -Pspaceboy.push=true|false overrides the manifest (CI compiles both).
val pushEnabled: Boolean = (project.findProperty("spaceboy.push") as String?)?.toBoolean()
    ?: rootProject.projectDir.resolve("../repobot.deploy.json").let { manifest ->
        manifest.isFile &&
            ((groovy.json.JsonSlurper().parse(manifest) as? Map<*, *>)?.get("capabilities") as? List<*>)
                .orEmpty().contains("PUSH")
    }

// LiveMap (docs/live.md) is optional the same way: osmdroid and the
// composable (src/map/) are compiled in only when the app's own code names
// LiveMap (a call, an import or an alias; not LiveMapMarker), so an app
// without a map neither downloads nor dexes it (a cold sandbox build: 25 s
// without, 31 to 40 s with, Dec 2026). -Pspaceboy.map=true|false overrides
// the scan (CI compiles both).
val mapEnabled: Boolean = (project.findProperty("spaceboy.map") as String?)?.toBoolean()
    ?: Regex("""\bLiveMap\b""").let { word ->
        listOf("src/main/kotlin", "src/main/java").map(projectDir::resolve).any { root ->
            root.walkTopDown().any { file ->
                file.isFile && file.extension in setOf("kt", "java") &&
                    !file.invariantSeparatorsPath.contains("/com/baseapp/android/live/") &&
                    word.containsMatchIn(file.readText())
            }
        }
    }

// Platform builds (android-build.yml) override the application id with the
// deploy-slug-derived id; local builds use the base id + per-flavor suffixes.
val applicationIdOverride = project.findProperty("appApplicationId") as String?
val displayNameOverride = project.findProperty("appDisplayName") as String?
// The app's own identity (gradle.properties; `spaceboy app rename` sets it).
val baseApplicationId = project.findProperty("spaceboy.applicationId") as String? ?: "com.baseapp.android"
val baseDisplayName = (project.findProperty("spaceboy.displayName") as String? ?: "Base App")
    .replace("'", "\\'") // an apostrophe ("Bob's Runs") must be escaped in a string resource

android {
    namespace = "com.baseapp.android"
    // Google Play requires API 36 for new apps and updates from 2026-08-31.
    compileSdk = 36

    defaultConfig {
        applicationId = applicationIdOverride ?: baseApplicationId
        minSdk = 26
        targetSdk = 36
        versionCode = (project.findProperty("appVersionCode") as String?)?.toInt() ?: 1
        versionName = (project.findProperty("appVersionName") as String?) ?: "0.1.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    // Flavors mirror the iOS schemes: Sandbox (local emulators, AUTH_MODE=local),
    // Development and Production (AUTH_MODE=builtin, values stamped by the
    // android-build.yml workflow into the flavor's config.properties asset).
    flavorDimensions += "environment"
    productFlavors {
        create("sandbox") {
            dimension = "environment"
            if (applicationIdOverride == null) {
                applicationIdSuffix = ".sandbox"
            }
            manifestPlaceholders["authScheme"] = "baseapp-sandbox"
            resValue("string", "app_name", displayNameOverride ?: "$baseDisplayName (Sandbox)")
        }
        create("development") {
            dimension = "environment"
            if (applicationIdOverride == null) {
                applicationIdSuffix = ".dev"
            }
            manifestPlaceholders["authScheme"] = "baseapp-dev"
            resValue("string", "app_name", displayNameOverride ?: "$baseDisplayName (Dev)")
        }
        create("production") {
            dimension = "environment"
            manifestPlaceholders["authScheme"] = "baseapp"
            resValue("string", "app_name", displayNameOverride ?: baseDisplayName)
        }
    }

    // Device builds are signed with the platform-managed per-project keystore
    // (injected as env vars by android-build.yml). Local release builds fall
    // back to the debug key so `assembleRelease` always works.
    val keystorePath = System.getenv("ANDROID_KEYSTORE_FILE")
    signingConfigs {
        if (!keystorePath.isNullOrEmpty()) {
            create("release") {
                storeFile = file(keystorePath)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("ANDROID_KEY_ALIAS") ?: "app"
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
                    ?: System.getenv("ANDROID_KEYSTORE_PASSWORD")
            }
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = if (!keystorePath.isNullOrEmpty()) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
        }
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    sourceSets["main"].java.srcDir(if (pushEnabled) "src/push/kotlin" else "src/pushOff/kotlin")
    if (mapEnabled) sourceSets["main"].java.srcDir("src/map/kotlin")
    // LiveMap's emulator test (connectedSandboxDebugAndroidTest -Pspaceboy.map=true).
    if (mapEnabled) sourceSets["androidTest"].java.srcDir("src/mapAndroidTest/kotlin")

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

// Sandbox twin of the iOS "Stamp Sandbox Config" build phase: copies the
// bootstrap-generated local dev JWT from web/app/.env.local into a generated
// config.local.properties asset (never committed), plus the machine's LAN IP
// so physical devices can reach the local emulators.
abstract class StampSandboxConfigTask : DefaultTask() {
    @get:Internal
    abstract val envLocalPath: Property<String>

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    init {
        // The token and LAN IP live outside tracked inputs; always re-stamp.
        outputs.upToDateWhen { false }
    }

    @TaskAction
    fun stamp() {
        var localAuthToken = ""
        val envLocal = File(envLocalPath.get())
        if (envLocal.isFile) {
            localAuthToken = envLocal.readLines()
                .firstOrNull { it.startsWith("VITE_LOCAL_AUTH_TOKEN=") }
                ?.substringAfter("=")
                ?.trim()
                ?: ""
        }
        if (localAuthToken.isEmpty()) {
            logger.warn(
                "[android:sandbox-config] warning: no VITE_LOCAL_AUTH_TOKEN found;"
                    + " run 'npm run bootstrap:env' at the repo root."
            )
        }

        val lanHost = NetworkInterface.getNetworkInterfaces().asSequence()
            .filter { runCatching { it.isUp && !it.isLoopback }.getOrDefault(false) }
            .flatMap { it.inetAddresses.asSequence() }
            .filterIsInstance<java.net.Inet4Address>()
            .firstOrNull { it.isSiteLocalAddress }
            ?.hostAddress
            ?: ""

        val properties = Properties()
        properties.setProperty("LOCAL_AUTH_TOKEN", localAuthToken)
        properties.setProperty("LOCAL_LAN_HOST", lanHost)
        val target = outputDir.get().asFile.resolve("config.local.properties")
        target.parentFile.mkdirs()
        target.outputStream().use { stream ->
            properties.store(stream, "Generated by StampSandboxConfigTask; never commit.")
        }
        logger.lifecycle(
            "[android:sandbox-config] Stamped sandbox config"
                + " (token ${if (localAuthToken.isEmpty()) "missing" else "present"},"
                + " host ${lanHost.ifEmpty { "unknown" }})"
        )
    }
}

androidComponents {
    onVariants(selector().withFlavor("environment" to "sandbox")) { variant ->
        val stampTask = project.tasks.register(
            "stamp${variant.name.replaceFirstChar { it.uppercase() }}SandboxConfig",
            StampSandboxConfigTask::class.java,
        ) {
            envLocalPath.set(
                project.rootProject.projectDir.resolve("../web/app/.env.local").absolutePath
            )
        }
        variant.sources.assets?.addGeneratedSourceDirectory(
            stampTask,
            StampSandboxConfigTask::outputDir,
        )
    }
}

// Refuses to build an app whose GRAPHQL_URL is empty (ConfigLoader would stop
// it at launch): the twin of the iOS "Check App Config" build phase
// (ios/check-app-config.sh). Spaceboy's build pipeline stamps the flavor's
// committed config.properties (scripts/lib/stamp-android-config.py); a plain
// local `./gradlew assembleDebug` reads the git-ignored
// src/developmentDebug/assets/config.local.properties that `spaceboy push`
// and `spaceboy app config` write (scripts/app-config.mjs).
abstract class CheckAppConfigTask : DefaultTask() {
    @get:Internal
    abstract val configPath: Property<String>

    @get:Internal
    abstract val overlayPath: Property<String>

    @get:Internal
    abstract val deployManifestPath: Property<String>

    @get:Internal
    abstract val variantName: Property<String>

    init {
        // The overlay is git-ignored and written outside the build; always re-check.
        outputs.upToDateWhen { false }
    }

    private fun read(path: String): Properties {
        val properties = Properties()
        val file = File(path)
        if (file.isFile) file.inputStream().use(properties::load)
        return properties
    }

    @TaskAction
    fun check() {
        val manifest = File(deployManifestPath.get())
        // Client-only projects (blank) have no backend: the app boots on a placeholder.
        if (manifest.isFile && Regex("\"clientOnly\"\\s*:\\s*true").containsMatchIn(manifest.readText())) return
        val committed = read(configPath.get()).getProperty("GRAPHQL_URL", "").trim()
        val overlay = read(overlayPath.get()).getProperty("GRAPHQL_URL", "").trim()
        val value = overlay.ifEmpty { committed }
        if (value.isNotEmpty()) {
            logger.lifecycle("[android:app-config] ${variantName.get()}: GRAPHQL_URL=$value")
            return
        }
        val message = if (variantName.get() == "developmentDebug") {
            "[android:app-config] GRAPHQL_URL is empty, so this build would crash at launch. " +
                "Point the app at your development backend, then build again: run `spaceboy app config` " +
                "(or `npm run app:config`) in the project folder. `spaceboy push` does it after every " +
                "development deploy; nothing deployed yet? Run `spaceboy push` first. It writes " +
                "android/app/src/developmentDebug/assets/config.local.properties (git-ignored)."
        } else {
            "[android:app-config] GRAPHQL_URL is empty in ${configPath.get()}, so this ${variantName.get()} " +
                "build would crash at launch. Only Spaceboy's build pipeline stamps it for this variant " +
                "(spaceboy build android). For a local build use `./gradlew assembleDebug` after `spaceboy app config`."
        }
        throw GradleException(message)
    }
}

androidComponents {
    onVariants { variant ->
        val flavor = variant.flavorName ?: return@onVariants
        if (flavor == "sandbox") return@onVariants
        val capitalized = variant.name.replaceFirstChar { it.uppercase() }
        val checkTask = project.tasks.register("check${capitalized}AppConfig", CheckAppConfigTask::class.java) {
            configPath.set(project.file("src/$flavor/assets/config.properties").absolutePath)
            overlayPath.set(project.file("src/${variant.name}/assets/config.local.properties").absolutePath)
            deployManifestPath.set(project.rootProject.projectDir.resolve("../repobot.deploy.json").absolutePath)
            variantName.set(variant.name)
        }
        project.tasks.matching { it.name == "pre${capitalized}Build" }.configureEach { dependsOn(checkTask) }
    }
}

if (pushEnabled) {
    androidComponents {
        onVariants { variant ->
            variant.sources.manifests.addStaticManifestFile("src/push/AndroidManifest.xml")
        }
    }
}

// `./gradlew assembleDebug` (the plain command agents and checkers run) builds
// the development flavor only: one APK (app/build/outputs/apk/development/debug/)
// in about half the time of all three. The other flavors build by name:
// assembleSandboxDebug (local emulators; npm run build:android), assembleProductionDebug.
afterEvaluate {
    tasks.named("assembleDebug") {
        setDependsOn(listOf(tasks.named("assembleDevelopmentDebug")))
    }
}

dependencies {
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.compose.foundation)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.compose.material.icons.core)
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.okhttp)
    // FCM, only for projects that declare PUSH (pushEnabled above). No
    // google-services plugin: FirebaseApp is initialized from the stamped
    // FCM_* config values (src/push/kotlin/.../push/PushTokensFactory.kt).
    if (pushEnabled) {
        implementation(libs.firebase.messaging)
    }
    // LiveMap's OpenStreetMap tiles (no API key), only for apps that call LiveMap (mapEnabled above).
    if (mapEnabled) {
        implementation(libs.osmdroid.android)
    }

    // LiveMap's emulator test: test APK only, plus the empty test activity in debug builds of map apps.
    if (mapEnabled) {
        debugImplementation(libs.androidx.compose.ui.test.manifest)
    }
    androidTestImplementation(platform(libs.androidx.compose.bom))
    androidTestImplementation(libs.androidx.compose.ui.test.junit4)
    androidTestImplementation(libs.androidx.test.runner)

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.okhttp.mockwebserver)
}
