package com.ethereumagent.agent.testclient

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.rememberDrawerState
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.ModalBottomSheetValue
import androidx.compose.material.rememberModalBottomSheetState
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import com.ethereumagent.agent.testclient.ui.*
import com.google.accompanist.navigation.material.BottomSheetNavigator
import com.google.accompanist.navigation.material.ExperimentalMaterialNavigationApi
import com.google.accompanist.navigation.material.ModalBottomSheetLayout
import com.reown.appkit.ui.AppKitTheme
import com.reown.appkit.ui.appKitGraph
import com.reown.appkit.ui.openAppKit

class MainActivity : ComponentActivity() {
    private val chatApp get() = application as AgentChatApplication

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        chatApp.handleOrQueueDeepLink(intent?.dataString)
        setContent {
            AppTheme(chatApp.chat.prefs.themeMode) {
                // System bar icons follow the in-app theme (which may differ from the device setting).
                val dark = App.colors.isDark
                LaunchedEffect(dark) {
                    val style = if (dark) SystemBarStyle.dark(android.graphics.Color.TRANSPARENT)
                        else SystemBarStyle.light(android.graphics.Color.TRANSPARENT, android.graphics.Color.TRANSPARENT)
                    enableEdgeToEdge(statusBarStyle = style, navigationBarStyle = style)
                }
                AppRoot(chatApp)
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        chatApp.handleOrQueueDeepLink(intent.dataString)
    }

    override fun onStop() {
        chatApp.chat.setCompilerForeground(false)
        super.onStop()
    }

    override fun onResume() {
        super.onResume()
        chatApp.chat.setCompilerForeground(true)
        chatApp.walletConnector()?.refreshAccount()
    }
}

@Composable
private fun AppRoot(app: AgentChatApplication) {
    val chat = app.chat
    // Hoisted above the wallet host: the UI keeps its place when AppKit finishes starting.
    val nav = remember { NavState() }
    val onboarding = remember { OnboardingState() }
    val toast = remember { ToastState() }
    val policyScope = remember { PolicyScopeState() }
    val runtime by app.wallet.collectAsState()
    WalletHost(runtime, app, onNetworkError = { toast.show("Couldn’t open the network chooser", AppIcons.Alert) }) { connect, chooseNetwork ->
        val env = UiEnv(chat, rememberWalletUi(app, runtime, connect, chooseNetwork), nav, toast, LocalContext.current)
        LaunchedEffect(env.wallet.account?.address, env.wallet.account?.chainId) {
            if (env.wallet.account != null) chat.recoverSwaps()
        }
        Box(Modifier.fillMaxSize().background(App.colors.bg)) {
            if (!chat.prefs.onboardingDone) Onboarding(env, onboarding) else Main(env, policyScope)
            // Toasts: top centre on mobile.
            toast.Host(Modifier.align(Alignment.TopCenter).statusBarsPadding().padding(top = 8.dp))
        }
        // Reviews from any chat, one at a time, over whatever screen is open.
        val review = chat.reviews.firstOrNull()
        if (review != null) {
            val color = recipientColors(App.colors, chat.history, review.plan.steps.map { it.to } + review.plan.skippedSteps.map { it.step.to })
            ReviewSheet(review, chat.reviews.size - 1, color, chat.prefs.advancedMode)
        } else {
            PromptInjectionWarning(chat.injectionReviews, chat.sessionId, chat::title)
        }
    }
}

/** Hosts AppKit's bottom-sheet navigation (connect wallet / choose network) once Reown is ready. */
@OptIn(ExperimentalMaterialNavigationApi::class)
@Composable
private fun WalletHost(
    runtime: WalletRuntime,
    app: AgentChatApplication,
    onNetworkError: () -> Unit,
    content: @Composable (connect: () -> Unit, chooseNetwork: () -> Unit) -> Unit,
) {
    if (runtime !is WalletRuntime.Ready) { content({}, {}); return }
    LaunchedEffect(runtime.connector) { app.dispatchPendingDeepLink() }
    val sheetState = rememberModalBottomSheetState(ModalBottomSheetValue.Hidden, skipHalfExpanded = true)
    val bottomSheetNavigator = remember { BottomSheetNavigator(sheetState) }
    val navController = rememberNavController(bottomSheetNavigator)
    LaunchedEffect(navController, runtime.connector) {
        navController.currentBackStackEntryFlow.collect { entry ->
            if (entry.destination.route == "app") runtime.connector.refreshAccount()
        }
    }
    AppKitTheme {
        ModalBottomSheetLayout(bottomSheetNavigator = bottomSheetNavigator, sheetShape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp)) {
            NavHost(navController = navController, startDestination = "app") {
                composable("app") {
                    AppTheme {
                        content(
                            { navController.openAppKit(onError = {}) },
                            { navController.openAppKit(shouldOpenChooseNetwork = true, onError = { onNetworkError() }) },
                        )
                    }
                }
                appKitGraph(navController)
            }
        }
    }
}

@Composable
private fun Main(env: UiEnv, policyScope: PolicyScopeState) {
    val nav = env.nav
    val c = App.colors
    val wide = LocalWide.current
    val drawerState = rememberDrawerState(DrawerValue.Closed)
    // The nav state is the source of truth for "open"; the drawer reports swipes back into it.
    LaunchedEffect(nav.drawerOpen, wide) { if (nav.drawerOpen && !wide) drawerState.open() else drawerState.close() }
    LaunchedEffect(drawerState.currentValue) { nav.drawerOpen = drawerState.currentValue == DrawerValue.Open }
    BackHandler(enabled = nav.drawerOpen && !wide) { nav.drawerOpen = false }
    BackHandler(enabled = !nav.drawerOpen && nav.stack.isNotEmpty()) { nav.pop() }

    val screens: @Composable () -> Unit = { Screens(env, policyScope) }
    if (wide) {
        Row(Modifier.fillMaxSize().background(c.bg)) {
            Box(Modifier.width(Layout.sidebar).fillMaxHeight()) { ChatSidebar(env) {} }
            Box(Modifier.width(1.dp).fillMaxHeight().background(c.border))
            Box(Modifier.weight(1f).fillMaxHeight()) { screens() }
        }
    } else {
        val width = (LocalConfiguration.current.screenWidthDp * 0.85f).dp.coerceAtMost(Layout.drawerMax)
        ModalNavigationDrawer(
            drawerContent = {
                ModalDrawerSheet(
                    Modifier.width(width), drawerShape = RoundedCornerShape(topEnd = Radius.lg, bottomEnd = Radius.lg),
                    drawerContainerColor = c.surface, windowInsets = WindowInsets(0),
                ) { ChatSidebar(env) { nav.drawerOpen = false } }
            },
            drawerState = drawerState, scrimColor = c.scrim,
            gesturesEnabled = nav.stack.isEmpty() || nav.drawerOpen,
            content = screens,
        )
    }
}

/** Chat is the root; pushed screens slide in from the right (`slow`) and out on back (`exit`). Fade only with reduced motion. */
@Composable
private fun Screens(env: UiEnv, policyScope: PolicyScopeState) {
    val nav = env.nav
    val reduced = LocalReducedMotion.current
    Column(Modifier.fillMaxSize().background(App.colors.bg).statusBarsPadding()) {
        if (nav.top != null) ChainSwitchBanner(env)
        AnimatedContent(
            targetState = nav.stack.toList(), contentKey = { it.lastOrNull() }, label = "screens",
            modifier = Modifier.weight(1f).navigationBarsPadding().imePadding(),
            transitionSpec = {
                val push = targetState.size >= initialState.size
                if (reduced) fadeIn(tween(Motion.SLOW)) togetherWith fadeOut(tween(Motion.EXIT))
                else if (push) (slideInHorizontally(tween(Motion.SLOW, easing = Motion.Standard)) { it } + fadeIn(tween(Motion.SLOW))) togetherWith fadeOut(tween(Motion.EXIT, easing = Motion.Exit))
                else fadeIn(tween(Motion.BASE)) togetherWith (slideOutHorizontally(tween(Motion.EXIT, easing = Motion.Exit)) { it } + fadeOut(tween(Motion.EXIT)))
            },
        ) { stack ->
            when (val route = stack.lastOrNull()) {
                null -> ChatTab(env)
                is Route.TxDetail -> TransactionDetail(env, route.id)
                Route.Activity -> ActivityScreen(env)
                Route.Settings -> SettingsScreen(env)
                Route.General -> GeneralSettings(env)
                Route.Model -> ModelSettings(env)
                Route.Networks -> NetworkSettings(env)
                Route.Wallet -> WalletSettings(env)
                Route.Policies -> PoliciesScreen(env, policyScope)
                Route.PolicyEdit -> PolicyEditScreen(env, policyScope)
                Route.Data -> DataSettings(env)
                Route.Contracts -> ChatTab(env, contracts = true)
            }
        }
    }
}
