pluginManagement {
    repositories {
        google {
            content {
                includeGroupByRegex("com\\.android.*")
                includeGroupByRegex("com\\.google.*")
                includeGroupByRegex("androidx.*")
            }
        }
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

// No setup on a machine with the Android SDK in its usual place: when neither
// local.properties nor ANDROID_HOME / ANDROID_SDK_ROOT names the SDK, point
// local.properties (git-ignored) at the default install, as Android Studio does.
run {
    val local = settingsDir.resolve("local.properties")
    val named = (local.isFile && local.readText().contains("sdk.dir")) ||
        !System.getenv("ANDROID_HOME").isNullOrEmpty() ||
        !System.getenv("ANDROID_SDK_ROOT").isNullOrEmpty()
    if (!named) {
        val home = System.getProperty("user.home")
        val sdk = listOf("$home/Library/Android/sdk", "$home/Android/Sdk")
            .map { java.io.File(it) }
            .firstOrNull { it.resolve("platforms").isDirectory }
        if (sdk != null) {
            local.appendText("sdk.dir=${sdk.absolutePath}\n")
            logger.lifecycle("[android] Using the Android SDK at ${sdk.absolutePath} (written to local.properties)")
        }
    }
}

// The project name lives in gradle.properties (spaceboy.appName; scripts/rename-app.mjs).
rootProject.name = providers.gradleProperty("spaceboy.appName").getOrElse("BaseAndroid")
include(":app")
