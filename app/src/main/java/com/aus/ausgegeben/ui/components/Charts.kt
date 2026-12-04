package com.aus.ausgegeben.ui.components

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import kotlin.math.roundToInt
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.aus.ausgegeben.R
import com.aus.ausgegeben.ui.theme.AppChartRevealSpring
import com.aus.ausgegeben.ui.theme.AppRadius
import com.aus.ausgegeben.ui.theme.AppSpacing
import com.aus.ausgegeben.ui.theme.ChartStrokeWidth
import com.aus.ausgegeben.ui.theme.appDividerColor
import com.aus.ausgegeben.ui.theme.chartColorAt
import com.aus.ausgegeben.ui.theme.rememberReduceMotion
import com.aus.ausgegeben.util.sumMoney
import com.aus.ausgegeben.ui.theme.financeExpenseColor
import com.aus.ausgegeben.ui.theme.financeExpenseTextColor
import com.aus.ausgegeben.ui.theme.financeIncomeColor
import com.aus.ausgegeben.ui.theme.financeIncomeTextColor
import com.aus.ausgegeben.ui.theme.forChartDisplay
import com.aus.ausgegeben.ui.theme.readableSecondaryColor
import com.aus.ausgegeben.util.CurrencyUtils
import com.aus.ausgegeben.util.CashFlowPoint

private val DONUT_STROKE = ChartStrokeWidth

@Composable
fun IncomeExpenseOverviewChart(
    expenseTotal: Double,
    incomeTotal: Double,
    currencyCode: String,
    actualExpense: Double = 0.0,
    upcomingExpense: Double = 0.0,
    upcomingIncome: Double = 0.0,
    privacyMode: Boolean = false,
    modifier: Modifier = Modifier
) {
    val expenseMinor = CurrencyUtils.toMinorUnits(expenseTotal)
    val incomeMinor = CurrencyUtils.toMinorUnits(incomeTotal)
    val combinedMinor = expenseMinor + incomeMinor
    if (combinedMinor <= 0L) return

    val expenseRatio = (expenseMinor.toDouble() / combinedMinor.toDouble()).toFloat()
    val incomeRatio = (incomeMinor.toDouble() / combinedMinor.toDouble()).toFloat()
    val expensePct = when {
        expenseMinor <= 0L -> 0
        incomeMinor <= 0L -> 100
        else -> (expenseRatio * 100f).roundToInt().coerceIn(1, 99)
    }
    val incomePct = when {
        incomeMinor <= 0L -> 0
        expenseMinor <= 0L -> 100
        else -> 100 - expensePct
    }
    val netMinor = incomeMinor - expenseMinor
    val net = CurrencyUtils.fromMinorUnits(netMinor)
    val savingsRate = if (incomeMinor > 0L) {
        java.text.NumberFormat.getPercentInstance(CurrencyUtils.localeForDisplay())
            .apply { maximumFractionDigits = 1 }
            .format(netMinor.toDouble() / incomeMinor.toDouble())
    } else null
    val disclosure = com.aus.ausgegeben.util.totalsDisclosure(upcomingExpense, upcomingIncome)
    fun fmt(v: Double) = if (privacyMode) "•••••" else CurrencyUtils.formatAmount(v, currencyCode)

    val reduceMotion = rememberReduceMotion()
    val animationKey = expenseMinor to incomeMinor
    val progress = remember { Animatable(if (reduceMotion) 1f else 0f) }

    LaunchedEffect(animationKey, reduceMotion) {
        if (reduceMotion) {
            progress.snapTo(1f)
            return@LaunchedEffect
        }
        progress.snapTo(0f)
        progress.animateTo(1f, AppChartRevealSpring)
    }

    val cardShape = RoundedCornerShape(AppRadius.card)
    val onSurfaceVariant = MaterialTheme.colorScheme.onSurfaceVariant
    val onBackground = MaterialTheme.colorScheme.onBackground
    val chartTrack = appDividerColor().copy(alpha = 0.55f)
    val expenseColor = financeExpenseColor()
    val incomeColor = financeIncomeColor()
    val expenseTextColor = financeExpenseTextColor()
    val incomeTextColor = financeIncomeTextColor()
    val chartDescription = stringResource(
        R.string.chart_overview_summary,
        fmt(net),
        fmt(incomeTotal),
        incomePct,
        fmt(expenseTotal),
        expensePct,
    )
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = AppSpacing.md, vertical = AppSpacing.xs)
            .appGlassCard(shape = cardShape)
            .semantics { contentDescription = chartDescription }
            .padding(vertical = AppSpacing.md)
    ) {
        Text(
            text = stringResource(R.string.chart_overview_title),
            style = com.aus.ausgegeben.ui.theme.sectionLabelStyle(),
            modifier = Modifier
                .padding(horizontal = AppSpacing.md)
                .padding(bottom = AppSpacing.sm)
        )

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 176.dp),
            contentAlignment = Alignment.Center
        ) {
            val chartSize = 160.dp
            Canvas(modifier = Modifier.size(chartSize)) {
                val strokePx = DONUT_STROKE.toPx()
                val arcSize = size.minDimension - strokePx * 2f
                val arcTopLeft = Offset(strokePx, strokePx)
                val arcBoxSize = Size(arcSize, arcSize)
                val gap = if (expenseMinor > 0L && incomeMinor > 0L) 3f else 0f
                val reveal = progress.value

                drawArc(
                    color = chartTrack,
                    startAngle = 0f,
                    sweepAngle = 360f,
                    useCenter = false,
                    style = Stroke(width = strokePx, cap = StrokeCap.Round),
                    size = arcBoxSize,
                    topLeft = arcTopLeft
                )

                if (expenseMinor > 0L) {
                    val expenseSweep = ((expenseRatio * 360f) - gap).coerceAtLeast(1f) * reveal
                    drawArc(
                        color = expenseColor,
                        startAngle = -90f + gap / 2f,
                        sweepAngle = expenseSweep,
                        useCenter = false,
                        style = Stroke(width = strokePx, cap = StrokeCap.Round),
                        size = arcBoxSize,
                        topLeft = arcTopLeft
                    )
                }

                if (incomeMinor > 0L) {
                    val incomeSweep = ((incomeRatio * 360f) - gap).coerceAtLeast(1f) * reveal
                    val incomeStart = -90f + expenseRatio * 360f * reveal + gap / 2f
                    drawArc(
                        color = incomeColor,
                        startAngle = incomeStart,
                        sweepAngle = incomeSweep,
                        useCenter = false,
                        style = Stroke(width = strokePx, cap = StrokeCap.Round),
                        size = arcBoxSize,
                        topLeft = arcTopLeft
                    )
                }
            }

            // Kept inside the ring: a seven-digit net used to run across it.
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                modifier = Modifier
                    .width(chartSize - DONUT_STROKE * 4)
                    .scale(0.88f + 0.12f * progress.value)
                    .alpha(((progress.value - 0.2f) / 0.8f).coerceIn(0f, 1f))
            ) {
                MoneyText(
                    text = fmt(net),
                    size = MoneySize.Headline,
                    minFontScale = 0.4f,
                    color = when {
                        netMinor > 0L -> incomeTextColor
                        netMinor < 0L -> expenseTextColor
                        else -> onBackground
                    }
                )
                AutoScalingText(
                    text = stringResource(if (disclosure.netIsAnticipated) R.string.summary_anticipated_net else R.string.chart_net_label),
                    style = MaterialTheme.typography.labelSmall,
                    minFontSize = 8.sp,
                    color = onSurfaceVariant,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.fillMaxWidth().padding(top = 2.dp),
                )
            }
        }

        if (savingsRate != null) {
            Text(
                text = stringResource(R.string.insights_savings_rate, savingsRate),
                style = MaterialTheme.typography.labelMedium.copy(fontFeatureSettings = "tnum"),
                color = onSurfaceVariant,
                textAlign = TextAlign.Center,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = AppSpacing.md)
                    .padding(bottom = AppSpacing.sm),
            )
        }

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = AppSpacing.md),
            horizontalArrangement = Arrangement.spacedBy(AppSpacing.sm)
        ) {
            OverviewLegendItem(
                color = expenseColor,
                valueColor = expenseTextColor,
                label = stringResource(if (disclosure.expenseIsAnticipated) R.string.summary_anticipated else R.string.summary_spent),
                value = fmt(expenseTotal),
                percent = expensePct,
                reveal = progress.value,
                stagger = 0.1f,
                modifier = Modifier.weight(1f),
            )
            OverviewLegendItem(
                color = incomeColor,
                valueColor = incomeTextColor,
                label = stringResource(R.string.summary_earned),
                value = fmt(incomeTotal),
                percent = incomePct,
                reveal = progress.value,
                stagger = 0.25f,
                modifier = Modifier.weight(1f),
            )
        }
        if (disclosure.expenseIsAnticipated) {
            Text(
                text = stringResource(R.string.category_budget_spent_to_date) + ": " +
                    fmt(actualExpense) + " · " +
                    stringResource(R.string.category_budget_upcoming) + ": " +
                    fmt(upcomingExpense),
                style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                color = onSurfaceVariant,
                textAlign = TextAlign.Center,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = AppSpacing.md)
                    .padding(top = AppSpacing.sm),
            )
        }
    }
}

@Composable
private fun OverviewLegendItem(
    color: Color,
    valueColor: Color,
    label: String,
    value: String,
    percent: Int,
    reveal: Float = 1f,
    stagger: Float = 0f,
    modifier: Modifier = Modifier,
) {
    val itemAlpha = ((reveal - stagger) / (1f - stagger)).coerceIn(0f, 1f)
    // Half the card each; the label and amount shrink to fit instead of breaking
    // mid-word as they did when each item sized itself.
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.Center,
        modifier = modifier.alpha(itemAlpha),
    ) {
        Box(
            modifier = Modifier
                .size(10.dp)
                .clip(CircleShape)
                .background(color)
        )
        Spacer(modifier = Modifier.width(AppSpacing.xs))
        Column(modifier = Modifier.weight(1f, fill = false)) {
            AutoScalingText(
                text = label,
                style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Normal),
                minFontSize = 9.sp,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Start,
            )
            MoneyText(text = value, size = MoneySize.Body, color = valueColor, textAlign = TextAlign.Start)
            Text(
                text = "$percent%",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

@Composable
fun DonutChart(
    data: Map<String, Double>,
    modifier: Modifier = Modifier,
    colors: Map<String, Color> = emptyMap(),
    centerLabel: String? = null,
    centerSubLabel: String? = null,
    chartSize: Dp = 148.dp,
    compact: Boolean = false,
    currencyCode: String = "EUR",
) {
    val total = data.values.sumMoney()
    val sorted = data.entries.sortedByDescending { it.value }
    val trackColor = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.18f)
    val reduceMotion = rememberReduceMotion()
    val animationKey = remember(data) { data.entries.sortedBy { it.key }.hashCode() }
    val progress = remember { Animatable(if (reduceMotion) 1f else 0f) }

    LaunchedEffect(animationKey, reduceMotion) {
        if (reduceMotion) {
            progress.snapTo(1f)
            return@LaunchedEffect
        }
        progress.snapTo(0f)
        progress.animateTo(1f, AppChartRevealSpring)
    }

    val chartDescription = if (total <= 0.0) {
        stringResource(R.string.chart_no_data)
    } else {
        stringResource(
            R.string.chart_breakdown_description,
            centerLabel ?: CurrencyUtils.formatAmount(total, currencyCode)
        )
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .semantics { contentDescription = chartDescription },
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        if (!compact && sorted.isNotEmpty() && total > 0.0) {
            AnimatedChartSegmentBar(
                segments = sorted.mapIndexed { index, (_, value) ->
                    val name = sorted[index].key
                    val color = colors[name]?.forChartDisplay(index) ?: chartColorAt(index)
                    color to (value / total).toFloat()
                },
                progress = progress.value,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = AppSpacing.md, vertical = AppSpacing.xs)
            )
        }

        Box(
            modifier = Modifier
                .defaultMinSize(minHeight = chartSize + if (compact) AppSpacing.xs else AppSpacing.md)
                .height(chartSize + if (compact) AppSpacing.xs else AppSpacing.md),
            contentAlignment = Alignment.Center
        ) {
            Canvas(modifier = Modifier.size(chartSize)) {
                val strokePx = DONUT_STROKE.toPx()
                val arcSize = size.minDimension - strokePx * 2f
                val arcTopLeft = Offset(strokePx, strokePx)
                val arcBoxSize = Size(arcSize, arcSize)
                val reveal = progress.value

                drawArc(
                    color = trackColor,
                    startAngle = 0f,
                    sweepAngle = 360f,
                    useCenter = false,
                    style = Stroke(width = 12.dp.toPx(), cap = StrokeCap.Round),
                    size = arcBoxSize,
                    topLeft = arcTopLeft
                )

                if (total > 0.0) {
                    var startAngle = -90f
                    val gapDegrees = if (sorted.size > 1) 2f else 0f

                    // First pass: compute each segment's floor-applied sweep, then
                    // proportionally rescale so the sum never exceeds 360° even when
                    // many tiny segments each get pushed up to the 0.5° minimum.
                    val rawSweeps = sorted.map { (_, value) ->
                        ((value / total).toFloat() * 360f - gapDegrees).coerceAtLeast(0.5f)
                    }
                    val totalRawSweep = rawSweeps.sum()
                    val scale = if (totalRawSweep > 0f) 360f / totalRawSweep else 1f

                    sorted.forEachIndexed { index, (name, value) ->
                        val fullSweep = rawSweeps[index] * scale
                        val segmentReveal = ((reveal * sorted.size) - index).coerceIn(0f, 1f)
                        val base = colors[name]?.forChartDisplay(index) ?: chartColorAt(index)
                        val easedReveal = segmentReveal * segmentReveal * (3f - 2f * segmentReveal)
                        val sweep = fullSweep * easedReveal
                        if (sweep <= 0f) return@forEachIndexed

                        drawArc(
                            color = base.copy(alpha = 0.15f * easedReveal),
                            startAngle = startAngle + gapDegrees / 2f,
                            sweepAngle = sweep,
                            useCenter = false,
                            style = Stroke(width = 12.dp.toPx() * 1.8f, cap = StrokeCap.Round),
                            size = arcBoxSize,
                            topLeft = arcTopLeft
                        )
                        
                        // Main Neon Segment
                        drawArc(
                            brush = Brush.sweepGradient(
                                0.0f to base.copy(alpha = 0.8f),
                                0.5f to base,
                                1.0f to base.copy(alpha = 0.8f),
                                center = center
                            ),
                            startAngle = startAngle + gapDegrees / 2f,
                            sweepAngle = sweep,
                            useCenter = false,
                            style = Stroke(width = 12.dp.toPx(), cap = StrokeCap.Round),
                            size = arcBoxSize,
                            topLeft = arcTopLeft
                        )
                        startAngle += fullSweep + gapDegrees
                    }
                }
            }

            if (centerLabel != null) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    modifier = Modifier
                        .width(chartSize - 12.dp * 4)
                        .scale(0.9f + 0.1f * progress.value)
                        .alpha(((progress.value - 0.15f) / 0.85f).coerceIn(0f, 1f))
                ) {
                    MoneyText(
                        text = centerLabel,
                        size = if (compact) MoneySize.Title else MoneySize.Headline,
                        minFontScale = 0.4f,
                        color = MaterialTheme.colorScheme.onBackground,
                        modifier = Modifier.padding(horizontal = AppSpacing.xxs)
                    )
                    if (centerSubLabel != null) {
                        Text(
                            text = centerSubLabel,
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            textAlign = TextAlign.Center,
                            modifier = Modifier.padding(top = 2.dp)
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun AnimatedChartSegmentBar(
    segments: List<Pair<Color, Float>>,
    progress: Float,
    modifier: Modifier = Modifier
) {
    val shape = RoundedCornerShape(AppRadius.pill)
    Row(
        modifier = modifier
            .height(7.dp)
            .clip(shape)
            .background(MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.18f))
    ) {
        segments.forEach { (color, weight) ->
            if (weight > 0f) {
                Box(
                    modifier = Modifier
                        .weight(weight.coerceAtLeast(0.01f))
                        .fillMaxHeight()
                        .background(color.copy(alpha = color.alpha * progress.coerceIn(0f, 1f)))
                )
            }
        }
    }
}

@Composable
fun AnimatedCategoryBar(
    ratio: Float,
    color: Color,
    modifier: Modifier = Modifier
) {
    val displayColor = color.forChartDisplay(0)
    val animatedRatio by animateFloatAsState(
        targetValue = ratio.coerceIn(0f, 1f),
        animationSpec = AppChartRevealSpring,
        label = "barFill"
    )
    val trackShape = RoundedCornerShape(AppRadius.pill)

    Box(
        modifier = modifier
            .fillMaxWidth()
            .height(6.dp)
            .clip(trackShape)
            .background(displayColor.copy(alpha = 0.12f))
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth(animatedRatio)
                .height(6.dp)
                .clip(trackShape)
                .background(displayColor)
        )
    }
}

// ── Pillar 1: Cash Flow Line Chart with mandatory 20% vertical headroom ──

private const val CASHFLOW_TOP_HEADROOM = 0.20f

private enum class CashFlowSeriesMode { BOTH, EXPENSE, INCOME }

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun CashFlowChart(
    trend: List<CashFlowPoint>,
    periodKey: String,
    currencyCode: String = "EUR",
    privacyMode: Boolean = false,
    modifier: Modifier = Modifier
) {
    if (trend.isEmpty()) return

    var seriesMode by remember(periodKey) { mutableStateOf(CashFlowSeriesMode.BOTH) }
    val showIncome = seriesMode == CashFlowSeriesMode.BOTH || seriesMode == CashFlowSeriesMode.INCOME
    val showExpense = seriesMode == CashFlowSeriesMode.BOTH || seriesMode == CashFlowSeriesMode.EXPENSE

    val incomeColor = financeIncomeColor()
    val expenseColor = financeExpenseColor()
    val trackColor = appDividerColor().copy(alpha = 0.35f)
    val reduceMotion = rememberReduceMotion()
    val animationKey = remember(trend, seriesMode) { trend.hashCode() * 31 + seriesMode.ordinal }
    val progress = remember { Animatable(if (reduceMotion) 1f else 0f) }

    LaunchedEffect(animationKey, reduceMotion) {
        if (reduceMotion) {
            progress.snapTo(1f)
            return@LaunchedEffect
        }
        progress.snapTo(0f)
        progress.animateTo(1f, AppChartRevealSpring)
    }

    val totalIncome = remember(trend) { trend.map { it.income }.sumMoney() }
    val totalExpense = remember(trend) { trend.map { it.expense }.sumMoney() }
    val chartDescription = stringResource(
        R.string.chart_cashflow_summary,
        if (privacyMode) "•••••" else CurrencyUtils.formatAmount(totalIncome, currencyCode),
        if (privacyMode) "•••••" else CurrencyUtils.formatAmount(totalExpense, currencyCode),
    )
    val chartBounds = remember(trend, showIncome, showExpense) {
        val visibleValues = buildList {
            if (showIncome) trend.forEach { add(it.income) }
            if (showExpense) trend.forEach { add(it.expense) }
        }
        // Always anchor baseline at 0 (or below if negative) so proportions are never distorted.
        val minV = minOf(0.0, visibleValues.minOrNull() ?: 0.0)
        val maxV = maxOf(0.0, visibleValues.maxOrNull() ?: 1.0)
        val range = (maxV - minV).coerceAtLeast(1.0)
        val paddedMax = maxV + range * CASHFLOW_TOP_HEADROOM
        minV to (paddedMax - minV)
    }
    val incomePath = remember { Path() }
    val expensePath = remember { Path() }
    val chartHeight = 144.dp
    val strokePx = 2.75.dp

    Column(modifier = modifier.fillMaxWidth()) {
        FlowRow(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = AppSpacing.xs)
                .padding(bottom = AppSpacing.xs),
            horizontalArrangement = Arrangement.spacedBy(AppSpacing.xs),
            verticalArrangement = Arrangement.spacedBy(AppSpacing.xxs),
        ) {
            listOf(
                CashFlowSeriesMode.BOTH to R.string.chart_series_both,
                CashFlowSeriesMode.EXPENSE to R.string.chart_series_expense,
                CashFlowSeriesMode.INCOME to R.string.chart_series_income,
            ).forEach { (mode, labelRes) ->
                FilterChip(
                    selected = seriesMode == mode,
                    onClick = { seriesMode = mode },
                    label = { Text(stringResource(labelRes), style = MaterialTheme.typography.labelSmall) },
                )
            }
        }

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = AppSpacing.xs)
                .height(chartHeight)
                .semantics { contentDescription = chartDescription }
        ) {
            Canvas(modifier = Modifier.fillMaxSize()) {
                val w = size.width
                val h = size.height
                val padTop = 14.dp.toPx()
                val padBottom = 14.dp.toPx()
                val padX = 8.dp.toPx()
                val chartW = (w - padX * 2f).coerceAtLeast(1f)
                val chartH = (h - padTop - padBottom).coerceAtLeast(1f)
                val reveal = progress.value
                val (minV, paddedRange) = chartBounds

                fun xFor(idx: Int): Float {
                    if (trend.size <= 1) return padX + chartW / 2f
                    return padX + (idx.toFloat() / (trend.size - 1)) * chartW
                }

                fun yFor(value: Double): Float {
                    val t = ((value - minV) / paddedRange).toFloat().coerceIn(0f, 1f)
                    return padTop + chartH * (1f - t)
                }

                // Grid lines
                for (i in 0..3) {
                    val gy = padTop + chartH * (i / 3f)
                    drawLine(
                        color = trackColor,
                        start = Offset(0f, gy),
                        end = Offset(w, gy),
                        strokeWidth = 1.dp.toPx()
                    )
                }

                // Income series
                if (showIncome) {
                    if (trend.size == 1) {
                        val pt = Offset(xFor(0), yFor(trend[0].income))
                        drawCircle(incomeColor.copy(alpha = reveal), radius = 4.5.dp.toPx(), center = pt)
                    } else {
                        incomePath.reset()
                        incomePath.moveTo(xFor(0), yFor(trend[0].income))
                        for (j in 0 until trend.size - 1) {
                            val x0 = xFor(j); val y0 = yFor(trend[j].income)
                            val x1 = xFor(j + 1); val y1 = yFor(trend[j + 1].income)
                            val cpX = (x0 + x1) / 2f
                            incomePath.cubicTo(cpX, y0, cpX, y1, x1, y1)
                        }
                        drawPath(
                            incomePath,
                            incomeColor.copy(alpha = reveal),
                            style = Stroke(width = strokePx.toPx(), cap = StrokeCap.Round),
                        )
                    }
                }

                // Expense series
                if (showExpense) {
                    if (trend.size == 1) {
                        val pt = Offset(xFor(0), yFor(trend[0].expense))
                        drawCircle(expenseColor.copy(alpha = reveal), radius = 4.5.dp.toPx(), center = pt)
                    } else {
                        expensePath.reset()
                        expensePath.moveTo(xFor(0), yFor(trend[0].expense))
                        for (j in 0 until trend.size - 1) {
                            val x0 = xFor(j); val y0 = yFor(trend[j].expense)
                            val x1 = xFor(j + 1); val y1 = yFor(trend[j + 1].expense)
                            val cpX = (x0 + x1) / 2f
                            expensePath.cubicTo(cpX, y0, cpX, y1, x1, y1)
                        }
                        drawPath(
                            expensePath,
                            expenseColor.copy(alpha = reveal),
                            style = Stroke(width = strokePx.toPx(), cap = StrokeCap.Round),
                        )
                    }
                }
            }
        }
    }
}

@Composable
fun CashFlowLegend(modifier: Modifier = Modifier) {
    Row(
        modifier = modifier,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp)
        ) {
            LegendDot(financeIncomeColor())
            Text(
                text = stringResource(R.string.filter_income),
                style = MaterialTheme.typography.labelSmall,
                color = readableSecondaryColor()
            )
        }
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp)
        ) {
            LegendDot(financeExpenseColor())
            Text(
                text = stringResource(R.string.filter_expense),
                style = MaterialTheme.typography.labelSmall,
                color = readableSecondaryColor()
            )
        }
    }
}

@Composable
private fun LegendDot(color: Color) {
    Box(
        modifier = Modifier
            .size(8.dp)
            .clip(CircleShape)
            .background(color)
    )
}
