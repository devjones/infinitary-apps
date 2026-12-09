package com.getinfinitary.app

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import com.getinfinitary.kit.PhoneBoard
import com.getinfinitary.kit.PhoneMessages
import com.getinfinitary.kit.PhoneReach
import com.getinfinitary.kit.PhoneRequest
import com.getinfinitary.kit.PhoneRowOpening
import com.getinfinitary.kit.PhoneSession
import com.getinfinitary.kit.PhoneTask
import com.getinfinitary.kit.PhoneTaskFacts
import com.getinfinitary.kit.PhoneTaskGroup
import com.getinfinitary.kit.PhoneTaskList
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive

/** The longest search the computer takes, in characters, as the iPhone and the Mac limit it. */
private const val SEARCH_MOST = 200

/**
 * Tasks, the iPhone's `PhoneTasks`: the board as the Mac's Tasks panel groups it (`PhoneTaskList`), narrowed by the
 * project focus, with a search that also finds older closed work and a tag row. Backlog and Done fold; the rest always
 * show their rows. A row's press follows the Mac's order (`PhoneBoard.opening`): a card on Home, or the task's record.
 * A long press, or the context-menu key, offers Open record and Pin. Ctrl+Shift+F opens the search from anywhere.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun TasksPane(session: PhoneSession, focus: ProjectFocus, findAsked: Int, openTask: (String) -> Unit, modifier: Modifier) {
    val palette = LocalPalette.current
    val scope = rememberCoroutineScope()
    val board by session.taskBoard.collectAsState()
    val cards by session.cards.collectAsState()
    val reach by session.reach.collectAsState()
    var query by rememberSaveable { mutableStateOf("") }
    var tag by rememberSaveable { mutableStateOf<String?>(null) }
    var searchOpen by rememberSaveable { mutableStateOf(false) }
    var expanded by rememberSaveable { mutableStateOf(setOf<String>()) }
    var earlier by remember { mutableStateOf(emptyList<PhoneTask>()) }
    var problem by remember { mutableStateOf<String?>(null) }
    val searchFocus = remember { FocusRequester() }

    LaunchedEffect(findAsked) {
        if (findAsked == 0) return@LaunchedEffect
        searchOpen = true
    }
    LaunchedEffect(searchOpen, findAsked) { if (searchOpen) runCatching { searchFocus.requestFocus() } }
    // A search also reads older closed work the board does not carry, once the computer is in reach.
    LaunchedEffect(query, reach) {
        earlier = emptyList(); problem = null
        val asked = query
        if (asked.isEmpty() || reach != PhoneReach.InReach) return@LaunchedEffect
        if (asked.length > SEARCH_MOST) { problem = PhoneMessages.`phoneTasksSearchTooLong`(); return@LaunchedEffect }
        runCatching { session.read(PhoneRequest.`search`.raw, listOf(JsonPrimitive(asked))) }
            .onSuccess { found -> earlier = (found as? JsonArray).orEmpty().mapNotNull { runCatching { PhoneTask.read(it) }.getOrNull() } }
            .onFailure { problem = it.message }
    }

    val list = remember(board, cards, query, tag, earlier, focus.focus) {
        PhoneTaskList(board, cards, query, tag, earlier, focus.focus)
    }
    LaunchedEffect(list.board != null && tag != null && list.tag == null) { if (list.board != null && tag != null && list.tag == null) tag = null }

    fun closeSearch() { query = ""; tag = null; searchOpen = false }

    fun open(task: PhoneTask) {
        when (val opening = PhoneBoard.opening(task, cards, canChange = session.canChange)) {
            is PhoneRowOpening.card -> { focus.letThrough(opening.id); session.show(opening.id) }
            PhoneRowOpening.showCard -> scope.launch {
                runCatching { session.change(PhoneRequest.`run`, listOf(JsonPrimitive(task.id), JsonPrimitive("show-card"))) }
                    .onFailure { openTask(task.id) }
            }
            else -> openTask(task.id)
        }
    }

    Column(modifier.testTag("tasks-pane")) {
        if (searchOpen) {
            SearchField(query, { query = it }, searchFocus, ::closeSearch)
            if (list.tagChips.isNotEmpty()) {
                Row(
                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = PhoneTheme.space4, vertical = 4.dp)
                        .testTag("tag-row"),
                    horizontalArrangement = Arrangement.spacedBy(PhoneTheme.space2),
                ) {
                    for (chip in list.tagChips) {
                        val pressed = chip.id == list.tag
                        Row(
                            Modifier.clip(CircleShape).background(if (pressed) palette.raised else Color.Transparent)
                                .border(1.dp, palette.line, CircleShape)
                                .clickable(role = Role.Tab) { tag = chip.id }.semantics { selected = pressed }
                                .heightIn(min = 32.dp).padding(horizontal = PhoneTheme.space3, vertical = 6.dp).testTag("tag-chip-${chip.handle}"),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(chip.name, style = PhoneFonts.mono, color = if (pressed) palette.text else palette.secondary)
                            chip.count?.let { Text(it.toString(), style = PhoneFonts.mono, color = palette.muted) }
                        }
                    }
                }
            }
        } else {
            Row(Modifier.fillMaxWidth().padding(horizontal = PhoneTheme.space2), horizontalArrangement = Arrangement.End) {
                IconButton(
                    onClick = { searchOpen = true },
                    modifier = Modifier.size(44.dp).testTag("tasks-search-open").semantics { contentDescription = PhoneMessages.`phoneTasksFind`() },
                ) { Icon(PhoneIcons.search, contentDescription = null, tint = palette.secondary, modifier = Modifier.size(18.dp)) }
            }
        }
        problem?.let { Text(it, style = PhoneFonts.caption, color = palette.warning, modifier = Modifier.padding(horizontal = PhoneTheme.space4)) }

        if (list.isEmpty) {
            Box(Modifier.fillMaxWidth().padding(PhoneTheme.space5), contentAlignment = Alignment.Center) {
                Text(
                    if (query.isNotEmpty() || tag != null) PhoneMessages.`phoneTasksNoMatch`() else PhoneMessages.`phoneTasksEmpty`(),
                    style = PhoneFonts.callout, color = palette.secondary, modifier = Modifier.testTag("tasks-empty"),
                )
            }
            return@Column
        }
        LazyColumn(Modifier.fillMaxWidth().weight(1f).testTag("tasks-list"), contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = PhoneTheme.space4, vertical = PhoneTheme.space2)) {
            for (part in list.parts) {
                val folds = part.section.folds
                // A search shows every group's rows, as the Mac's does.
                val open = !folds || part.id in expanded || query.isNotEmpty() || tag != null
                item(key = "group-${part.id}") {
                    GroupHeader(part, open) { expanded = if (part.id in expanded) expanded - part.id else expanded + part.id }
                }
                if (open) {
                    items(part.rows, key = { "row-${part.id}-${it.id}" }) { row ->
                        part.restStart(row)?.let { rest ->
                            Text(rest.title.uppercase(), style = PhoneFonts.micro, color = palette.muted,
                                modifier = Modifier.padding(top = PhoneTheme.space2, bottom = 2.dp).semantics { heading() }.testTag("subline-${rest.raw}"))
                        }
                        TaskRow(session, row, part, list, { open(it) }, openTask, row == part.rows.last() && part.aside.isEmpty())
                    }
                    items(part.aside, key = { "aside-${part.id}-${it.id}" }) { card ->
                        Row(
                            Modifier.fillMaxWidth().clickable(role = Role.Button) {
                                scope.launch { runCatching { session.bringBack(card.id) } }
                                focus.letThrough(card.id)
                                session.show(card.id)
                            }.heightIn(min = 44.dp).padding(vertical = PhoneTheme.space3).testTag("aside-${card.id}")
                                .semantics { stateDescription = PhoneMessages.`phoneTasksRestoreHint`() },
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Icon(PhoneIcons.card, contentDescription = null, tint = palette.accent, modifier = Modifier.size(14.dp).padding(end = 0.dp))
                            Spacer(Modifier.width(PhoneTheme.space3))
                            Text(card.title, style = PhoneFonts.body, color = palette.text, maxLines = 2)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SearchField(query: String, change: (String) -> Unit, focus: FocusRequester, close: () -> Unit) {
    val palette = LocalPalette.current
    Row(
        Modifier.fillMaxWidth().padding(horizontal = PhoneTheme.space4, vertical = PhoneTheme.space2)
            .background(palette.raised, RoundedCornerShape(PhoneTheme.controlRadius)).border(1.dp, palette.line, RoundedCornerShape(PhoneTheme.controlRadius))
            .padding(start = PhoneTheme.space3),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(PhoneIcons.search, contentDescription = null, tint = palette.muted, modifier = Modifier.size(16.dp))
        Spacer(Modifier.width(PhoneTheme.space2))
        Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
            if (query.isEmpty()) Text(PhoneMessages.`phoneTasksSearch`(), style = PhoneFonts.body, color = palette.muted)
            BasicTextField(
                query, change, singleLine = true, textStyle = PhoneFonts.body.copy(color = palette.text), cursorBrush = SolidColor(palette.accent),
                modifier = Modifier.fillMaxWidth().focusRequester(focus).testTag("tasks-search").onPreviewKeyEvent { event ->
                    if (event.type == KeyEventType.KeyDown && event.key == Key.Escape) { close(); true } else false
                },
            )
        }
        IconButton(
            onClick = close, modifier = Modifier.size(44.dp).testTag("tasks-search-close")
                .semantics { contentDescription = PhoneMessages.`phoneTasksCloseSearch`() },
        ) { Icon(PhoneIcons.close, contentDescription = null, tint = palette.secondary, modifier = Modifier.size(16.dp)) }
    }
}

/** The Mac's micro label; only a folding group is a button, and only it shows its count. */
@Composable
private fun GroupHeader(part: PhoneTaskList.Part, open: Boolean, toggle: () -> Unit) {
    val palette = LocalPalette.current
    val title = part.section.title.uppercase()
    if (part.section.folds) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 44.dp).clickable(role = Role.Button, onClick = toggle).testTag("group-${part.id}")
                .semantics {
                    contentDescription = "${part.section.title}, ${part.count}"
                    stateDescription = if (open) PhoneMessages.`phoneTasksGroupExpanded`() else PhoneMessages.`phoneTasksGroupCollapsed`()
                },
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(PhoneTheme.space2),
        ) {
            Text(title, style = PhoneFonts.micro, color = palette.muted)
            Text(part.count.toString(), style = PhoneFonts.micro, color = palette.muted, modifier = Modifier.weight(1f))
            Icon(if (open) PhoneIcons.chevronDown else PhoneIcons.chevronRight, contentDescription = null, tint = palette.secondary, modifier = Modifier.size(14.dp))
        }
    } else {
        Box(Modifier.fillMaxWidth().heightIn(min = 44.dp).semantics { heading() }.testTag("group-${part.id}"), contentAlignment = Alignment.CenterStart) {
            Text(title, style = PhoneFonts.micro, color = palette.muted)
        }
    }
}

/**
 * The Mac's row: its status mark, the key and title with the one dim word after them, then, only while its computer
 * cannot take work now, why not. A part sits indented under its parent; a Queued row adds the dated wait line.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun TaskRow(
    session: PhoneSession,
    row: PhoneTaskList.Row,
    part: PhoneTaskList.Part,
    list: PhoneTaskList,
    open: (PhoneTask) -> Unit,
    openRecord: (String) -> Unit,
    last: Boolean,
) {
    val palette = LocalPalette.current
    val scope = rememberCoroutineScope()
    val task = row.task
    val status = PhoneTaskFacts.status(task)
    val word = PhoneTaskList.word(task)
    val trailing = list.trailing(task)
    val wait = part.waitLine(task)
    var menu by remember { mutableStateOf(false) }
    val waiting = part.section == PhoneTaskList.Section.group(PhoneTaskGroup.waiting)
    val title = buildAnnotatedString {
        withStyle(SpanStyle(color = palette.muted, fontFamily = PhoneFonts.data)) { append("${task.key} ") }
        withStyle(SpanStyle(color = if (waiting) palette.text else palette.secondary)) { append(task.title) }
        if (word.isNotEmpty()) withStyle(SpanStyle(color = if (word == PhoneMessages.`phoneTaskFactsCouldNotStart`()) palette.warning else palette.muted)) { append(" · $word") }
    }
    val spoken = listOfNotNull(
        task.key, task.title, word.ifEmpty { null }, list.projectName(task).ifEmpty { null },
        if (trailing.outOfReach) trailing.reach else null, status.label,
    ).joinToString(", ")
    Box {
        Row(
            Modifier.fillMaxWidth()
                .combinedClickable(onClick = { open(task) }, onLongClick = { menu = true })
                .onPreviewKeyEvent { event ->
                    // The context-menu key, and Shift+F10, open the row's moves from a keyboard.
                    if (event.type == KeyEventType.KeyDown && (event.key == Key.Menu || (event.key == Key.F10 && event.nativeKeyEvent.isShiftPressed))) {
                        menu = true; true
                    } else false
                }
                .semantics { contentDescription = spoken }
                .padding(start = (row.depth * 20).dp).heightIn(min = 44.dp).padding(vertical = PhoneTheme.space3)
                .testTag("task-${task.id}"),
            verticalAlignment = Alignment.Top,
        ) {
            Box(Modifier.width(20.dp).padding(top = 5.dp), contentAlignment = Alignment.Center) { TaskMark(status) }
            Spacer(Modifier.width(PhoneTheme.space3))
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(PhoneTheme.space2)) {
                Row(verticalAlignment = Alignment.Top) {
                    Text(title, style = PhoneFonts.body, maxLines = 3, modifier = Modifier.weight(1f))
                    if (trailing.outOfReach) {
                        Spacer(Modifier.width(PhoneTheme.space2))
                        Text(trailing.reach, style = PhoneFonts.mono, color = if (trailing.connecting) palette.muted else palette.warning, maxLines = 1)
                    }
                }
                wait?.let { Text(it, style = PhoneFonts.mono, color = palette.secondary) }
            }
        }
        if (!last) HorizontalDivider(Modifier.align(Alignment.BottomStart).padding(start = (32 + row.depth * 20).dp), color = palette.line)
        DropdownMenu(menu, onDismissRequest = { menu = false }, containerColor = palette.panel) {
            DropdownMenuItem(
                text = { Text(PhoneMessages.`phoneRowMoveOpenRecord`(), style = PhoneFonts.body, color = palette.text) },
                onClick = { menu = false; openRecord(task.id) }, modifier = Modifier.testTag("row-open-record"),
            )
            DropdownMenuItem(
                text = { Text(if (task.pinnedAt == null) PhoneMessages.`taskPinPin`() else PhoneMessages.`taskPinUnpin`(), style = PhoneFonts.body, color = palette.text) },
                enabled = session.canChange,
                onClick = {
                    menu = false
                    scope.launch {
                        runCatching { session.change(PhoneRequest.`pin`, listOf(JsonPrimitive(task.id), JsonPrimitive(task.pinnedAt == null))) }
                            .onFailure { session.say(it.message ?: PhoneMessages.`phoneTaskChangeRefused`()) }
                    }
                },
                modifier = Modifier.testTag("row-pin"),
            )
        }
    }
}

/** A task's status mark, as the Mac's row draws it: a ring by state, filled while it works, a tick when done. */
@Composable
fun TaskMark(status: PhoneTaskFacts.Status) {
    val palette = LocalPalette.current
    val wait = if (status.outOfReach) null else status.wait
    val mark = status.mark
    val color = when {
        status.outOfReach -> palette.warning
        wait == "checks" || wait == "batch" -> palette.accent
        mark == "working" -> palette.warning
        mark == "starting" -> palette.accent
        mark == "idle" -> palette.ok
        mark == "interrupted" -> palette.danger
        mark == "waiting" -> palette.accent
        mark == "dropped" -> palette.muted
        else -> palette.secondary
    }
    val strong = palette.lineStrong
    Canvas(Modifier.size(12.dp)) {
        val unit = size.width / 16f
        val center = Offset(8 * unit, 8 * unit)
        val line = 1.5f * unit
        when (mark) {
            "done" -> drawPath(Path().apply { moveTo(2 * unit, 8 * unit); lineTo(6 * unit, 12 * unit); lineTo(14 * unit, 3 * unit) },
                color, style = Stroke(line, cap = StrokeCap.Round))
            "dropped" -> {
                drawLine(color, Offset(3 * unit, 3 * unit), Offset(13 * unit, 13 * unit), line, StrokeCap.Round)
                drawLine(color, Offset(13 * unit, 3 * unit), Offset(3 * unit, 13 * unit), line, StrokeCap.Round)
            }
            else -> {
                when {
                    mark == "starting" -> {
                        drawCircle(strong, 5 * unit, center, style = Stroke(line))
                        drawArc(palette.accent, -90f, 270f, false, Offset(3 * unit, 3 * unit), androidx.compose.ui.geometry.Size(10 * unit, 10 * unit), style = Stroke(line))
                    }
                    wait != null -> {
                        drawCircle(palette.accent, 6 * unit, center, style = Stroke(1.2f * unit, pathEffect = androidx.compose.ui.graphics.PathEffect.dashPathEffect(floatArrayOf(2.6f * unit, 2.1f * unit))))
                        drawCircle(color, 3 * unit, center)
                    }
                    else -> {
                        if (mark == "working" || mark == "idle" || mark == "interrupted") drawCircle(color, 6 * unit, center)
                        drawCircle(color, 6 * unit, center, style = Stroke(1.2f * unit))
                    }
                }
                if (mark == "queued" || mark == "waiting") drawCircle(color, (if (mark == "waiting") 3 else 2) * unit, center)
            }
        }
    }
}
