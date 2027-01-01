import { forwardRef, useCallback, type ForwardRefExoticComponent, type RefAttributes, type SVGProps } from 'react'
import { HugeiconsIcon, type IconSvgElement } from '@hugeicons/react'
import '../styles/thinking-icon.css'
import { turnable } from './turning'
import { useOffscreenPause } from './offscreenMotion'
import Activity01Icon from '@hugeicons/core-free-icons/Activity01Icon'
import Add01Icon from '@hugeicons/core-free-icons/Add01Icon'
import AddSquareIcon from '@hugeicons/core-free-icons/AddSquareIcon'
import Alert02Icon from '@hugeicons/core-free-icons/Alert02Icon'
import AlertCircleIcon from '@hugeicons/core-free-icons/AlertCircleIcon'
import Archive01Icon from '@hugeicons/core-free-icons/Archive01Icon'
import ArrowTurnBackwardIcon from '@hugeicons/core-free-icons/ArrowTurnBackwardIcon'
import ArchiveRestoreIcon from '@hugeicons/core-free-icons/ArchiveRestoreIcon'
import ArrowShrink02Icon from '@hugeicons/core-free-icons/ArrowShrink02Icon'
import ArrowDataTransferHorizontalIcon from '@hugeicons/core-free-icons/ArrowDataTransferHorizontalIcon'
import UnfoldMoreIcon from '@hugeicons/core-free-icons/UnfoldMoreIcon'
import ArrowDown01Icon from '@hugeicons/core-free-icons/ArrowDown01Icon'
import ArrowDown02Icon from '@hugeicons/core-free-icons/ArrowDown02Icon'
import ArrowDownDoubleIcon from '@hugeicons/core-free-icons/ArrowDownDoubleIcon'
import ArrowDownLeft01Icon from '@hugeicons/core-free-icons/ArrowDownLeft01Icon'
import ArrowLeft01Icon from '@hugeicons/core-free-icons/ArrowLeft01Icon'
import ArrowLeft02Icon from '@hugeicons/core-free-icons/ArrowLeft02Icon'
import ArrowRight01Icon from '@hugeicons/core-free-icons/ArrowRight01Icon'
import ArrowRight02Icon from '@hugeicons/core-free-icons/ArrowRight02Icon'
import ArrowTurnForwardIcon from '@hugeicons/core-free-icons/ArrowTurnForwardIcon'
import ArrowUp01Icon from '@hugeicons/core-free-icons/ArrowUp01Icon'
import ArrowUp02Icon from '@hugeicons/core-free-icons/ArrowUp02Icon'
import ArrowUpDoubleIcon from '@hugeicons/core-free-icons/ArrowUpDoubleIcon'
import ArrowUpRight01Icon from '@hugeicons/core-free-icons/ArrowUpRight01Icon'
import CircleArrowUp02Icon from '@hugeicons/core-free-icons/CircleArrowUp02Icon'
import BulbIcon from '@hugeicons/core-free-icons/BulbIcon'
import Key01Icon from '@hugeicons/core-free-icons/Key01Icon'
import Attachment01Icon from '@hugeicons/core-free-icons/Attachment01Icon'
import BookOpen01Icon from '@hugeicons/core-free-icons/BookOpen01Icon'
import Brain01Icon from '@hugeicons/core-free-icons/Brain01Icon'
import Brain03Icon from '@hugeicons/core-free-icons/Brain03Icon'
import BotIcon from '@hugeicons/core-free-icons/BotIcon'
import CheckListIcon from '@hugeicons/core-free-icons/CheckListIcon'
import GlobalSearchIcon from '@hugeicons/core-free-icons/GlobalSearchIcon'
import PencilEdit01Icon from '@hugeicons/core-free-icons/PencilEdit01Icon'
import Search02Icon from '@hugeicons/core-free-icons/Search02Icon'
import ToolsIcon from '@hugeicons/core-free-icons/ToolsIcon'
import BrowserIcon from '@hugeicons/core-free-icons/BrowserIcon'
import BubbleChatAddIcon from '@hugeicons/core-free-icons/BubbleChatAddIcon'
import BubbleChatTemporaryIcon from '@hugeicons/core-free-icons/BubbleChatTemporaryIcon'
import BubbleChatIcon from '@hugeicons/core-free-icons/BubbleChatIcon'
import BubbleChatQuestionIcon from '@hugeicons/core-free-icons/BubbleChatQuestionIcon'
import Cancel01Icon from '@hugeicons/core-free-icons/Cancel01Icon'
import CancelCircleIcon from '@hugeicons/core-free-icons/CancelCircleIcon'
import CancelSquareIcon from '@hugeicons/core-free-icons/CancelSquareIcon'
import CheckmarkCircle02Icon from '@hugeicons/core-free-icons/CheckmarkCircle02Icon'
import CheckmarkSquare01Icon from '@hugeicons/core-free-icons/CheckmarkSquare01Icon'
import CircleDotDashedIcon from '@hugeicons/core-free-icons/CircleDotDashedIcon'
import CircleDotIcon from '@hugeicons/core-free-icons/CircleDotIcon'
import CircleIcon from '@hugeicons/core-free-icons/CircleIcon'
import MinusSignCircleIcon from '@hugeicons/core-free-icons/MinusSignCircleIcon'
import CircleGaugeIcon from '@hugeicons/core-free-icons/CircleGaugeIcon'
import CleanIcon from '@hugeicons/core-free-icons/CleanIcon'
import ClipboardIcon from '@hugeicons/core-free-icons/ClipboardIcon'
import Clock01Icon from '@hugeicons/core-free-icons/Clock01Icon'
import CloudIcon from '@hugeicons/core-free-icons/CloudIcon'
import Coins01Icon from '@hugeicons/core-free-icons/Coins01Icon'
import ComputerIcon from '@hugeicons/core-free-icons/ComputerIcon'
import ComputerPhoneSyncIcon from '@hugeicons/core-free-icons/ComputerPhoneSyncIcon'
import ComputerTerminal01Icon from '@hugeicons/core-free-icons/ComputerTerminal01Icon'
import CookieIcon from '@hugeicons/core-free-icons/CookieIcon'
import Copy01Icon from '@hugeicons/core-free-icons/Copy01Icon'
import CpuIcon from '@hugeicons/core-free-icons/CpuIcon'
import Cursor01Icon from '@hugeicons/core-free-icons/Cursor01Icon'
import DashboardSpeed01Icon from '@hugeicons/core-free-icons/DashboardSpeed01Icon'
import Delete02Icon from '@hugeicons/core-free-icons/Delete02Icon'
import Download04Icon from '@hugeicons/core-free-icons/Download04Icon'
import DragDropVerticalIcon from '@hugeicons/core-free-icons/DragDropVerticalIcon'
import Edit02Icon from '@hugeicons/core-free-icons/Edit02Icon'
import File01Icon from '@hugeicons/core-free-icons/File01Icon'
import File02Icon from '@hugeicons/core-free-icons/File02Icon'
import FileAddIcon from '@hugeicons/core-free-icons/FileAddIcon'
import FileArchiveIcon from '@hugeicons/core-free-icons/FileArchiveIcon'
import FileBracesIcon from '@hugeicons/core-free-icons/FileBracesIcon'
import FileCodeIcon from '@hugeicons/core-free-icons/FileCodeIcon'
import FileCogIcon from '@hugeicons/core-free-icons/FileCogIcon'
import FileDatabaseIcon from '@hugeicons/core-free-icons/FileDatabaseIcon'
import FileEmpty02Icon from '@hugeicons/core-free-icons/FileEmpty02Icon'
import FileExportIcon from '@hugeicons/core-free-icons/FileExportIcon'
import FileImageIcon from '@hugeicons/core-free-icons/FileImageIcon'
import FileScriptIcon from '@hugeicons/core-free-icons/FileScriptIcon'
import FileSpreadsheetIcon from '@hugeicons/core-free-icons/FileSpreadsheetIcon'
import FileTerminalIcon from '@hugeicons/core-free-icons/FileTerminalIcon'
import FileVerifiedIcon from '@hugeicons/core-free-icons/FileVerifiedIcon'
import Flag01Icon from '@hugeicons/core-free-icons/Flag01Icon'
import FlashIcon from '@hugeicons/core-free-icons/FlashIcon'
import Folder01Icon from '@hugeicons/core-free-icons/Folder01Icon'
import FolderAddIcon from '@hugeicons/core-free-icons/FolderAddIcon'
import FolderLibraryIcon from '@hugeicons/core-free-icons/FolderLibraryIcon'
import FolderOpenIcon from '@hugeicons/core-free-icons/FolderOpenIcon'
import FolderSearchIcon from '@hugeicons/core-free-icons/FolderSearchIcon'
import LayoutTwoColumnIcon from '@hugeicons/core-free-icons/LayoutTwoColumnIcon'
import GitBranchIcon from '@hugeicons/core-free-icons/GitBranchIcon'
import GitCommitHorizontalIcon from '@hugeicons/core-free-icons/GitCommitHorizontalIcon'
import GitCompareIcon from '@hugeicons/core-free-icons/GitCompareIcon'
import GitForkIcon from '@hugeicons/core-free-icons/GitForkIcon'
import GithubIcon from '@hugeicons/core-free-icons/GithubIcon'
import GitMergeIcon from '@hugeicons/core-free-icons/GitMergeIcon'
import GitPullRequestIcon from '@hugeicons/core-free-icons/GitPullRequestIcon'
import GitPullRequestClosedIcon from '@hugeicons/core-free-icons/GitPullRequestClosedIcon'
import GitPullRequestDraftIcon from '@hugeicons/core-free-icons/GitPullRequestDraftIcon'
import Globe02Icon from '@hugeicons/core-free-icons/Globe02Icon'
import ArrowExpandDiagonal01Icon from '@hugeicons/core-free-icons/ArrowExpandDiagonal01Icon'
import GridViewIcon from '@hugeicons/core-free-icons/GridViewIcon'
import HammerIcon from '@hugeicons/core-free-icons/HammerIcon'
import HashtagIcon from '@hugeicons/core-free-icons/HashtagIcon'
import HistoryIcon from '@hugeicons/core-free-icons/HistoryIcon'
import HardDriveIcon from '@hugeicons/core-free-icons/HardDriveIcon'
import Home01Icon from '@hugeicons/core-free-icons/Home01Icon'
import Image01Icon from '@hugeicons/core-free-icons/Image01Icon'
import InboxIcon from '@hugeicons/core-free-icons/InboxIcon'
import Infinity01Icon from '@hugeicons/core-free-icons/Infinity01Icon'
import IncognitoIcon from '@hugeicons/core-free-icons/IncognitoIcon'
import InformationCircleIcon from '@hugeicons/core-free-icons/InformationCircleIcon'
import JavaScriptIcon from '@hugeicons/core-free-icons/JavaScriptIcon'
import KeyboardIcon from '@hugeicons/core-free-icons/KeyboardIcon'
import LaptopIcon from '@hugeicons/core-free-icons/LaptopIcon'
import Layers01Icon from '@hugeicons/core-free-icons/Layers01Icon'
import Link01Icon from '@hugeicons/core-free-icons/Link01Icon'
import Unlink01Icon from '@hugeicons/core-free-icons/Unlink01Icon'
import WifiOff01Icon from '@hugeicons/core-free-icons/WifiOff01Icon'
import LinkSquare02Icon from '@hugeicons/core-free-icons/LinkSquare02Icon'
import Loading03Icon from '@hugeicons/core-free-icons/Loading03Icon'
import Logout01Icon from '@hugeicons/core-free-icons/Logout01Icon'
import MagicWand01Icon from '@hugeicons/core-free-icons/MagicWand01Icon'
import MessageMultiple01Icon from '@hugeicons/core-free-icons/MessageMultiple01Icon'
import Mic01Icon from '@hugeicons/core-free-icons/Mic01Icon'
import MicOff01Icon from '@hugeicons/core-free-icons/MicOff01Icon'
import AudioWave01Icon from '@hugeicons/core-free-icons/AudioWave01Icon'
import MoreHorizontalIcon from '@hugeicons/core-free-icons/MoreHorizontalIcon'
import MoreVerticalIcon from '@hugeicons/core-free-icons/MoreVerticalIcon'
import NetworkIcon from '@hugeicons/core-free-icons/NetworkIcon'
import Notification02Icon from '@hugeicons/core-free-icons/Notification02Icon'
import NotificationOff02Icon from '@hugeicons/core-free-icons/NotificationOff02Icon'
import Mail01Icon from '@hugeicons/core-free-icons/Mail01Icon'
import MailOpen01Icon from '@hugeicons/core-free-icons/MailOpen01Icon'
import MailSearch01Icon from '@hugeicons/core-free-icons/MailSearch01Icon'
import PaletteIcon from '@hugeicons/core-free-icons/PaletteIcon'
import NotebookPenIcon from '@hugeicons/core-free-icons/NotebookPenIcon'
import PictureInPictureOnIcon from '@hugeicons/core-free-icons/PictureInPictureOnIcon'
import TextFontIcon from '@hugeicons/core-free-icons/TextFontIcon'
import TextWrapIcon from '@hugeicons/core-free-icons/TextWrapIcon'
import AppWindowIcon from '@hugeicons/core-free-icons/AppWindowIcon'
import PanelLeftIcon from '@hugeicons/core-free-icons/PanelLeftIcon'
import PanelRightCloseIcon from '@hugeicons/core-free-icons/PanelRightCloseIcon'
import PanelRightOpenIcon from '@hugeicons/core-free-icons/PanelRightOpenIcon'
import PauseIcon from '@hugeicons/core-free-icons/PauseIcon'
import PinIcon from '@hugeicons/core-free-icons/PinIcon'
import PinOffIcon from '@hugeicons/core-free-icons/PinOffIcon'
import PlayIcon from '@hugeicons/core-free-icons/PlayIcon'
import PlugIcon from '@hugeicons/core-free-icons/PlugIcon'
import PlugZapIcon from '@hugeicons/core-free-icons/PlugZapIcon'
import Radio01Icon from '@hugeicons/core-free-icons/Radio01Icon'
import Redo02Icon from '@hugeicons/core-free-icons/Redo02Icon'
import RefreshIcon from '@hugeicons/core-free-icons/RefreshIcon'
import Remove01Icon from '@hugeicons/core-free-icons/Remove01Icon'
import RepeatIcon from '@hugeicons/core-free-icons/RepeatIcon'
import Robot01Icon from '@hugeicons/core-free-icons/Robot01Icon'
import RotateCcwIcon from '@hugeicons/core-free-icons/RotateCcwIcon'
import SaveIcon from '@hugeicons/core-free-icons/SaveIcon'
import Scissor01Icon from '@hugeicons/core-free-icons/Scissor01Icon'
import Search01Icon from '@hugeicons/core-free-icons/Search01Icon'
import SentIcon from '@hugeicons/core-free-icons/SentIcon'
import ServerStack01Icon from '@hugeicons/core-free-icons/ServerStack01Icon'
import Settings01Icon from '@hugeicons/core-free-icons/Settings01Icon'
import Shield01Icon from '@hugeicons/core-free-icons/Shield01Icon'
import ShieldCheckIcon from '@hugeicons/core-free-icons/ShieldCheckIcon'
import ShieldOffIcon from '@hugeicons/core-free-icons/ShieldOffIcon'
import SidebarRight01Icon from '@hugeicons/core-free-icons/SidebarRight01Icon'
import SlidersHorizontalIcon from '@hugeicons/core-free-icons/SlidersHorizontalIcon'
import SmartPhone01Icon from '@hugeicons/core-free-icons/SmartPhone01Icon'
import SourceCodeIcon from '@hugeicons/core-free-icons/SourceCodeIcon'
import SparklesIcon from '@hugeicons/core-free-icons/SparklesIcon'
import QuoteDownIcon from '@hugeicons/core-free-icons/QuoteDownIcon'
import SmileIcon from '@hugeicons/core-free-icons/SmileIcon'
import SmilePlusIcon from '@hugeicons/core-free-icons/SmilePlusIcon'
import SortByDown02Icon from '@hugeicons/core-free-icons/SortByDown02Icon'
import SortByUp02Icon from '@hugeicons/core-free-icons/SortByUp02Icon'
import Moon02Icon from '@hugeicons/core-free-icons/Moon02Icon'
import FlaskConicalIcon from '@hugeicons/core-free-icons/FlaskConicalIcon'
import SquareIcon from '@hugeicons/core-free-icons/SquareIcon'
import SquareLock01Icon from '@hugeicons/core-free-icons/SquareLock01Icon'
import SquareUnlock01Icon from '@hugeicons/core-free-icons/SquareUnlock01Icon'
import MessageLock01Icon from '@hugeicons/core-free-icons/MessageLock01Icon'
import StarIcon from '@hugeicons/core-free-icons/StarIcon'
import StickyNote01Icon from '@hugeicons/core-free-icons/StickyNote01Icon'
import StopIcon from '@hugeicons/core-free-icons/StopIcon'
import Structure01Icon from '@hugeicons/core-free-icons/Structure01Icon'
import Target01Icon from '@hugeicons/core-free-icons/Target01Icon'
import Calendar03Icon from '@hugeicons/core-free-icons/Calendar03Icon'
import ChartHistogramIcon from '@hugeicons/core-free-icons/ChartHistogramIcon'
import CheckmarkBadge01Icon from '@hugeicons/core-free-icons/CheckmarkBadge01Icon'
import QuillWrite02Icon from '@hugeicons/core-free-icons/QuillWrite02Icon'
import Tag01Icon from '@hugeicons/core-free-icons/Tag01Icon'
import Task01Icon from '@hugeicons/core-free-icons/Task01Icon'
import TerminalIcon from '@hugeicons/core-free-icons/TerminalIcon'
import Tick02Icon from '@hugeicons/core-free-icons/Tick02Icon'
import Undo02Icon from '@hugeicons/core-free-icons/Undo02Icon'
import UndoIcon from '@hugeicons/core-free-icons/UndoIcon'
import Upload04Icon from '@hugeicons/core-free-icons/Upload04Icon'
import UserCircleIcon from '@hugeicons/core-free-icons/UserCircleIcon'
import UserGroupIcon from '@hugeicons/core-free-icons/UserGroupIcon'
import UserAdd01Icon from '@hugeicons/core-free-icons/UserAdd01Icon'
import UserIcon from '@hugeicons/core-free-icons/UserIcon'
import ViewIcon from '@hugeicons/core-free-icons/ViewIcon'
import ViewOffSlashIcon from '@hugeicons/core-free-icons/ViewOffSlashIcon'
import VolumeHighIcon from '@hugeicons/core-free-icons/VolumeHighIcon'
import WebhookIcon from '@hugeicons/core-free-icons/WebhookIcon'
import WorkflowCircle03Icon from '@hugeicons/core-free-icons/WorkflowCircle03Icon'
import WorkflowSquare01Icon from '@hugeicons/core-free-icons/WorkflowSquare01Icon'
import Wrench01Icon from '@hugeicons/core-free-icons/Wrench01Icon'
import FullScreenIcon from '@hugeicons/core-free-icons/FullScreenIcon'
import MinimizeScreenIcon from '@hugeicons/core-free-icons/MinimizeScreenIcon'
import FitToScreenIcon from '@hugeicons/core-free-icons/FitToScreenIcon'
import ArrowHorizontalIcon from '@hugeicons/core-free-icons/ArrowHorizontalIcon'
import Wifi01Icon from '@hugeicons/core-free-icons/Wifi01Icon'

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'stroke'> {
  size?: number | string
  stroke?: number | string
  absoluteStrokeWidth?: boolean
}

export type IconComponent = ForwardRefExoticComponent<IconProps & RefAttributes<SVGSVGElement>>
/** Compatibility for existing generic icon-button and menu contracts. */
export type LucideIcon = IconComponent

function createIcon(name: string, icon: IconSvgElement): IconComponent {
  const Component = forwardRef<SVGSVGElement, IconProps>(function AppIcon({ size = 16, stroke, strokeWidth, className = '', ...props }, ref) {
    // A spinner class (icon-spin, spin, animate-spin…) turns a wrapper span instead of the svg (lib/turning.tsx).
    return turnable(className, (svgClass) => <HugeiconsIcon
      ref={ref}
      icon={icon}
      size={size}
      strokeWidth={strokeWidth === undefined ? (typeof stroke === 'number' ? stroke : 1.5) : Number(strokeWidth)}
      {...(typeof stroke === 'string' ? { stroke } : {})}
      aria-hidden={props['aria-label'] ? undefined : true}
      data-icon-library="hugeicons"
      className={`mousse-icon ${svgClass}`.trim()}
      {...props}
    />)
  })
  Component.displayName = name
  return Component
}

// Individual, static imports keep the free Stroke Rounded collection tree-shakeable.
export const Activity = /* @__PURE__ */ createIcon('Activity', Activity01Icon)
export const AlertTriangle = /* @__PURE__ */ createIcon('AlertTriangle', Alert02Icon)
export const Archive = /* @__PURE__ */ createIcon('Archive', Archive01Icon)
/** Two arrows passing each other (⇄): swaps between two views. */
export const ArrowLeftRight = /* @__PURE__ */ createIcon('ArrowLeftRight', ArrowDataTransferHorizontalIcon)
export const ArrowDownLeft = /* @__PURE__ */ createIcon('ArrowDownLeft', ArrowDownLeft01Icon)
export const ArrowLeft = /* @__PURE__ */ createIcon('ArrowLeft', ArrowLeft02Icon)
export const ArrowRight = /* @__PURE__ */ createIcon('ArrowRight', ArrowRight02Icon)
export const ArrowTurnForward = /* @__PURE__ */ createIcon('ArrowTurnForward', ArrowTurnForwardIcon)
export const ArrowUp = /* @__PURE__ */ createIcon('ArrowUp', ArrowUp02Icon)
export const ArrowUpRight = /* @__PURE__ */ createIcon('ArrowUpRight', ArrowUpRight01Icon)
export const CircleArrowUp = /* @__PURE__ */ createIcon('CircleArrowUp', CircleArrowUp02Icon)
export const Bell = /* @__PURE__ */ createIcon('Bell', Notification02Icon)
export const BellOff = /* @__PURE__ */ createIcon('BellOff', NotificationOff02Icon)
export const Mail = /* @__PURE__ */ createIcon('Mail', Mail01Icon)
export const Calendar = /* @__PURE__ */ createIcon('Calendar', Calendar03Icon)
export const ChartHistogram = /* @__PURE__ */ createIcon('ChartHistogram', ChartHistogramIcon)
export const BadgeCheck = /* @__PURE__ */ createIcon('BadgeCheck', CheckmarkBadge01Icon)
export const Quill = /* @__PURE__ */ createIcon('Quill', QuillWrite02Icon)
export const Tag = /* @__PURE__ */ createIcon('Tag', Tag01Icon)
export const MailSearch = /* @__PURE__ */ createIcon('MailSearch', MailSearch01Icon)
export const MailOpen = /* @__PURE__ */ createIcon('MailOpen', MailOpen01Icon)
export const BookOpen = /* @__PURE__ */ createIcon('BookOpen', BookOpen01Icon)
export const Bot = /* @__PURE__ */ createIcon('Bot', Robot01Icon)
export const Braces = /* @__PURE__ */ createIcon('Braces', SourceCodeIcon)
export const Check = /* @__PURE__ */ createIcon('Check', Tick02Icon)
export const CheckSquare = /* @__PURE__ */ createIcon('CheckSquare', CheckmarkSquare01Icon)
export const ChevronsUpDown = /* @__PURE__ */ createIcon('ChevronsUpDown', UnfoldMoreIcon)
export const ChevronDown = /* @__PURE__ */ createIcon('ChevronDown', ArrowDown01Icon)
export const ChevronLeft = /* @__PURE__ */ createIcon('ChevronLeft', ArrowLeft01Icon)
export const ChevronRight = /* @__PURE__ */ createIcon('ChevronRight', ArrowRight01Icon)
export const ChevronUp = /* @__PURE__ */ createIcon('ChevronUp', ArrowUp01Icon)
export const CircleAlert = /* @__PURE__ */ createIcon('CircleAlert', AlertCircleIcon)
export const CircleCheck = /* @__PURE__ */ createIcon('CircleCheck', CheckmarkCircle02Icon)
export const CircleDot = /* @__PURE__ */ createIcon('CircleDot', CircleDotIcon)
export const CircleDotDashed = /* @__PURE__ */ createIcon('CircleDotDashed', CircleDotDashedIcon)
export const Circle = /* @__PURE__ */ createIcon('Circle', CircleIcon)
export const CircleMinus = /* @__PURE__ */ createIcon('CircleMinus', MinusSignCircleIcon)
export const CircleGauge = /* @__PURE__ */ createIcon('CircleGauge', CircleGaugeIcon)
export const Clipboard = /* @__PURE__ */ createIcon('Clipboard', ClipboardIcon)
export const ClipboardList = /* @__PURE__ */ createIcon('ClipboardList', Task01Icon)
export const Clock = /* @__PURE__ */ createIcon('Clock', Clock01Icon)
export const Cloud = /* @__PURE__ */ createIcon('Cloud', CloudIcon)
export const Coins = /* @__PURE__ */ createIcon('Coins', Coins01Icon)
export const Code2 = /* @__PURE__ */ createIcon('Code2', SourceCodeIcon)
export const Columns2 = /* @__PURE__ */ createIcon('Columns2', LayoutTwoColumnIcon)
export const Copy = /* @__PURE__ */ createIcon('Copy', Copy01Icon)
export const Cpu = /* @__PURE__ */ createIcon('Cpu', CpuIcon)
export const Crosshair = /* @__PURE__ */ createIcon('Crosshair', Target01Icon)
export const Download = /* @__PURE__ */ createIcon('Download', Download04Icon)
export const Edit = /* @__PURE__ */ createIcon('Edit', Edit02Icon)
export const ExternalLink = /* @__PURE__ */ createIcon('ExternalLink', LinkSquare02Icon)
export const Eye = /* @__PURE__ */ createIcon('Eye', ViewIcon)
export const EyeOff = /* @__PURE__ */ createIcon('EyeOff', ViewOffSlashIcon)
export const File = /* @__PURE__ */ createIcon('File', File01Icon)
export const FileArchive = /* @__PURE__ */ createIcon('FileArchive', FileArchiveIcon)
export const FileBlank = /* @__PURE__ */ createIcon('FileBlank', FileEmpty02Icon)
export const FileBraces = /* @__PURE__ */ createIcon('FileBraces', FileBracesIcon)
export const FileCodePage = /* @__PURE__ */ createIcon('FileCodePage', FileCodeIcon)
export const FileCog = /* @__PURE__ */ createIcon('FileCog', FileCogIcon)
export const FileDatabase = /* @__PURE__ */ createIcon('FileDatabase', FileDatabaseIcon)
export const FileImage = /* @__PURE__ */ createIcon('FileImage', FileImageIcon)
export const FileOutput = /* @__PURE__ */ createIcon('FileOutput', FileExportIcon)
export const FileSpreadsheet = /* @__PURE__ */ createIcon('FileSpreadsheet', FileSpreadsheetIcon)
export const FileTerminal = /* @__PURE__ */ createIcon('FileTerminal', FileTerminalIcon)
export const FileText = /* @__PURE__ */ createIcon('FileText', File02Icon)
export const Folder = /* @__PURE__ */ createIcon('Folder', Folder01Icon)
export const FolderKanban = /* @__PURE__ */ createIcon('FolderKanban', FolderLibraryIcon)
export const FolderOpen = /* @__PURE__ */ createIcon('FolderOpen', FolderOpenIcon)
export const FolderPlus = /* @__PURE__ */ createIcon('FolderPlus', FolderAddIcon)
export const Gauge = /* @__PURE__ */ createIcon('Gauge', DashboardSpeed01Icon)
export const GitBranch = /* @__PURE__ */ createIcon('GitBranch', GitBranchIcon)
export const GitCommitHorizontal = /* @__PURE__ */ createIcon('GitCommitHorizontal', GitCommitHorizontalIcon)
export const GitCompare = /* @__PURE__ */ createIcon('GitCompare', GitCompareIcon)
export const GitFork = /* @__PURE__ */ createIcon('GitFork', GitForkIcon)
export const GitHub = /* @__PURE__ */ createIcon('GitHub', GithubIcon)
export const GitMerge = /* @__PURE__ */ createIcon('GitMerge', GitMergeIcon)
export const GitPullRequest = /* @__PURE__ */ createIcon('GitPullRequest', GitPullRequestIcon)
export const GitPullRequestClosed = /* @__PURE__ */ createIcon('GitPullRequestClosed', GitPullRequestClosedIcon)
export const GitPullRequestDraft = /* @__PURE__ */ createIcon('GitPullRequestDraft', GitPullRequestDraftIcon)
export const Globe = /* @__PURE__ */ createIcon('Globe', Globe02Icon)
export const Maximize = /* @__PURE__ */ createIcon('Maximize', ArrowExpandDiagonal01Icon)
export const FullScreen = /* @__PURE__ */ createIcon('FullScreen', FullScreenIcon)
export const ExitFullScreen = /* @__PURE__ */ createIcon('ExitFullScreen', MinimizeScreenIcon)
export const FitPage = /* @__PURE__ */ createIcon('FitPage', FitToScreenIcon)
export const FitWidth = /* @__PURE__ */ createIcon('FitWidth', ArrowHorizontalIcon)
export const GripVertical = /* @__PURE__ */ createIcon('GripVertical', DragDropVerticalIcon)
export const Hammer = /* @__PURE__ */ createIcon('Hammer', HammerIcon)
export const Hash = /* @__PURE__ */ createIcon('Hash', HashtagIcon)
export const History = /* @__PURE__ */ createIcon('History', HistoryIcon)
export const HardDrive = /* @__PURE__ */ createIcon('HardDrive', HardDriveIcon)
export const House = /* @__PURE__ */ createIcon('House', Home01Icon)
export const Inbox = /* @__PURE__ */ createIcon('Inbox', InboxIcon)
export const Infinity = /* @__PURE__ */ createIcon('Infinity', Infinity01Icon)
export const Incognito = /* @__PURE__ */ createIcon('Incognito', IncognitoIcon)
export const Info = /* @__PURE__ */ createIcon('Info', InformationCircleIcon)
export const Keyboard = /* @__PURE__ */ createIcon('Keyboard', KeyboardIcon)
export const Laptop = /* @__PURE__ */ createIcon('Laptop', LaptopIcon)
export const Layers = /* @__PURE__ */ createIcon('Layers', Layers01Icon)
export const LayoutGrid = /* @__PURE__ */ createIcon('LayoutGrid', GridViewIcon)
export const Lightbulb = /* @__PURE__ */ createIcon('Lightbulb', BulbIcon)
export const Link2 = /* @__PURE__ */ createIcon('Link2', Link01Icon)
export const Unlink = /* @__PURE__ */ createIcon('Unlink', Unlink01Icon)
export const ListTree = /* @__PURE__ */ createIcon('ListTree', Structure01Icon)
export const Loader2 = /* @__PURE__ */ createIcon('Loader2', Loading03Icon)
export const Lock = /* @__PURE__ */ createIcon('Lock', SquareLock01Icon)
export const LockOpen = /* @__PURE__ */ createIcon('LockOpen', SquareUnlock01Icon)
export const MessageLock = /* @__PURE__ */ createIcon('MessageLock', MessageLock01Icon)
export const KeyRound = /* @__PURE__ */ createIcon('KeyRound', Key01Icon)
export const MessageSquare = /* @__PURE__ */ createIcon('MessageSquare', BubbleChatIcon)
export const MessageSquarePlus = /* @__PURE__ */ createIcon('MessageSquarePlus', BubbleChatAddIcon)
/** A chat bubble drawn in dots: a place with no threads yet. */
export const MessageSquareDashed = /* @__PURE__ */ createIcon('MessageSquareDashed', BubbleChatTemporaryIcon)
export const MessagesSquare = /* @__PURE__ */ createIcon('MessagesSquare', MessageMultiple01Icon)
export const Mic = /* @__PURE__ */ createIcon('Mic', Mic01Icon)
export const MicOff = /* @__PURE__ */ createIcon('MicOff', MicOff01Icon)
export const Milestone = /* @__PURE__ */ createIcon('Milestone', Flag01Icon)
export const Minus = /* @__PURE__ */ createIcon('Minus', Remove01Icon)
export const Monitor = /* @__PURE__ */ createIcon('Monitor', ComputerIcon)
export const MonitorSmartphone = /* @__PURE__ */ createIcon('MonitorSmartphone', ComputerPhoneSyncIcon)
export const MoreHorizontal = /* @__PURE__ */ createIcon('MoreHorizontal', MoreHorizontalIcon)
export const MoreVertical = /* @__PURE__ */ createIcon('MoreVertical', MoreVerticalIcon)
export const MousePointer2 = /* @__PURE__ */ createIcon('MousePointer2', Cursor01Icon)
export const Network = /* @__PURE__ */ createIcon('Network', NetworkIcon)
export const Palette = /* @__PURE__ */ createIcon('Palette', PaletteIcon)
export const NotebookPen = /* @__PURE__ */ createIcon('NotebookPen', NotebookPenIcon)
/** The pill, a small window over other apps. */
export const PictureInPicture = /* @__PURE__ */ createIcon('PictureInPicture', PictureInPictureOnIcon)
export const TextFont = /* @__PURE__ */ createIcon('TextFont', TextFontIcon)
export const WrapText = /* @__PURE__ */ createIcon('WrapText', TextWrapIcon)
export const AppWindow = /* @__PURE__ */ createIcon('AppWindow', AppWindowIcon)
export const PanelLeft = /* @__PURE__ */ createIcon('PanelLeft', PanelLeftIcon)
export const PanelRightClose = /* @__PURE__ */ createIcon('PanelRightClose', PanelRightCloseIcon)
export const PanelRightOpen = /* @__PURE__ */ createIcon('PanelRightOpen', PanelRightOpenIcon)
export const Paperclip = /* @__PURE__ */ createIcon('Paperclip', Attachment01Icon)
export const Pause = /* @__PURE__ */ createIcon('Pause', PauseIcon)
/** A notification inside the app window: a small toast card with two lines of text. */
export const AppNotification = /* @__PURE__ */ createIcon('AppNotification', [
  ['path', { d: 'M3 9C3 6.79086 4.79086 5 7 5H17C19.2091 5 21 6.79086 21 9V15C21 17.2091 19.2091 19 17 19H7C4.79086 19 3 17.2091 3 15V9Z', stroke: 'currentColor', strokeLinejoin: 'round', strokeWidth: '1.5', key: '0' }],
  ['path', { d: 'M7.5 10H16.5', stroke: 'currentColor', strokeLinecap: 'round', strokeWidth: '1.5', key: '1' }],
  ['path', { d: 'M7.5 14H13', stroke: 'currentColor', strokeLinecap: 'round', strokeWidth: '1.5', key: '2' }]
])
export const Pencil = /* @__PURE__ */ createIcon('Pencil', Edit02Icon)
export const Pin = /* @__PURE__ */ createIcon('Pin', PinIcon)
export const Play = /* @__PURE__ */ createIcon('Play', PlayIcon)
export const Plug = /* @__PURE__ */ createIcon('Plug', PlugIcon)
export const PlugZap = /* @__PURE__ */ createIcon('PlugZap', PlugZapIcon)
export const Plus = /* @__PURE__ */ createIcon('Plus', Add01Icon)
export const Radio = /* @__PURE__ */ createIcon('Radio', Radio01Icon)
export const Redo2 = /* @__PURE__ */ createIcon('Redo2', Redo02Icon)
export const RefreshCw = /* @__PURE__ */ createIcon('RefreshCw', RefreshIcon)
export const Repeat = /* @__PURE__ */ createIcon('Repeat', RepeatIcon)
export const RotateCcw = /* @__PURE__ */ createIcon('RotateCcw', RotateCcwIcon)
/** A plain counter-clockwise arrow (↺), without RotateCcw's dotted arc. */
export const RotateCcwArrow = /* @__PURE__ */ createIcon('RotateCcwArrow', UndoIcon)
export const Save = /* @__PURE__ */ createIcon('Save', SaveIcon)
export const Scissors = /* @__PURE__ */ createIcon('Scissors', Scissor01Icon)
export const Search = /* @__PURE__ */ createIcon('Search', Search01Icon)
/** Stacked layers with a lens: the search that finds everything (threads, archived, bots, chats, messages). */
export const SearchEverything = /* @__PURE__ */ createIcon('SearchEverything', [
  ['path', { d: 'M2.5 6.5 9 3.2l6.5 3.3L9 9.8z', stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round', key: '0' }],
  ['path', { d: 'M2.5 10.5 9 13.8', stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round', key: '1' }],
  ['circle', { cx: '16.5', cy: '16.5', r: '4', stroke: 'currentColor', key: '2' }],
  ['path', { d: 'm22 22-2.6-2.6', stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round', key: '3' }]
])
export const Send = /* @__PURE__ */ createIcon('Send', SentIcon)
export const Server = /* @__PURE__ */ createIcon('Server', ServerStack01Icon)
export const Settings = /* @__PURE__ */ createIcon('Settings', Settings01Icon)
export const Shield = /* @__PURE__ */ createIcon('Shield', Shield01Icon)
export const ShieldCheck = /* @__PURE__ */ createIcon('ShieldCheck', ShieldCheckIcon)
export const ShieldOff = /* @__PURE__ */ createIcon('ShieldOff', ShieldOffIcon)
export const Brain = /* @__PURE__ */ createIcon('Brain', Brain01Icon)
/** Hugeicons Brain 03, the chat's thinking glyph held still: a bot's memory. */
export const BrainMemory = /* @__PURE__ */ createIcon('BrainMemory', Brain03Icon)
export const SidebarRight = /* @__PURE__ */ createIcon('SidebarRight', SidebarRight01Icon)
export const Sparkles = /* @__PURE__ */ createIcon('Sparkles', SparklesIcon)
export const Smile = /* @__PURE__ */ createIcon('Smile', SmileIcon)
export const SmilePlus = /* @__PURE__ */ createIcon('SmilePlus', SmilePlusIcon)
export const SortNewest = /* @__PURE__ */ createIcon('SortNewest', SortByDown02Icon)
export const SortOldest = /* @__PURE__ */ createIcon('SortOldest', SortByUp02Icon)
export const Moon = /* @__PURE__ */ createIcon('Moon', Moon02Icon)
export const FlaskConical = /* @__PURE__ */ createIcon('FlaskConical', FlaskConicalIcon)
export const Square = /* @__PURE__ */ createIcon('Square', SquareIcon)
export const Sliders = /* @__PURE__ */ createIcon('Sliders', SlidersHorizontalIcon)
export const Smartphone = /* @__PURE__ */ createIcon('Smartphone', SmartPhone01Icon)
export const SquarePlus =/* @__PURE__ */ createIcon('SquarePlus', AddSquareIcon)
export const SquareX = /* @__PURE__ */ createIcon('SquareX', CancelSquareIcon)
export const Star = /* @__PURE__ */ createIcon('Star', StarIcon)
export const StickyNote = /* @__PURE__ */ createIcon('StickyNote', StickyNote01Icon)
export const Terminal = /* @__PURE__ */ createIcon('Terminal', TerminalIcon)
export const TerminalSquare = /* @__PURE__ */ createIcon('TerminalSquare', ComputerTerminal01Icon)
export const Trash2 = /* @__PURE__ */ createIcon('Trash2', Delete02Icon)
export const Undo2 = /* @__PURE__ */ createIcon('Undo2', Undo02Icon)
export const Quote = /* @__PURE__ */ createIcon('Quote', QuoteDownIcon)
export const Reply = /* @__PURE__ */ createIcon('Reply', ArrowTurnBackwardIcon)
export const Upload = /* @__PURE__ */ createIcon('Upload', Upload04Icon)
export const User = /* @__PURE__ */ createIcon('User', UserIcon)
export const UserPlus = /* @__PURE__ */ createIcon('UserPlus', UserAdd01Icon)
export const UserCircle = /* @__PURE__ */ createIcon('UserCircle', UserCircleIcon)
export const Users = /* @__PURE__ */ createIcon('Users', UserGroupIcon)
export const Wand2 = /* @__PURE__ */ createIcon('Wand2', MagicWand01Icon)
export const Webhook = /* @__PURE__ */ createIcon('Webhook', WebhookIcon)
export const Workflow = /* @__PURE__ */ createIcon('Workflow', WorkflowSquare01Icon)
export const Automations = /* @__PURE__ */ createIcon('Automations', WorkflowCircle03Icon)
export const Wrench = /* @__PURE__ */ createIcon('Wrench', Wrench01Icon)
export const X = /* @__PURE__ */ createIcon('X', Cancel01Icon)
export const Zap = /* @__PURE__ */ createIcon('Zap', FlashIcon)
export const ArrowDown = /* @__PURE__ */ createIcon('ArrowDown', ArrowDown02Icon)
export const ChevronsDown = /* @__PURE__ */ createIcon('ChevronsDown', ArrowDownDoubleIcon)
export const ChevronsUp = /* @__PURE__ */ createIcon('ChevronsUp', ArrowUpDoubleIcon)
export const CircleX = /* @__PURE__ */ createIcon('CircleX', CancelCircleIcon)
export const FileCode = /* @__PURE__ */ createIcon('FileCode', FileScriptIcon)
export const FilePlus = /* @__PURE__ */ createIcon('FilePlus', FileAddIcon)
export const FileApproved = /* @__PURE__ */ createIcon('FileApproved', FileVerifiedIcon)
export const FileJs = /* @__PURE__ */ createIcon('FileJs', JavaScriptIcon)
export const FolderSearch = /* @__PURE__ */ createIcon('FolderSearch', FolderSearchIcon)
export const Logout = /* @__PURE__ */ createIcon('Logout', Logout01Icon)
export const MessageQuestion = /* @__PURE__ */ createIcon('MessageQuestion', BubbleChatQuestionIcon)
export const Image = /* @__PURE__ */ createIcon('Image', Image01Icon)
export const Stop = /* @__PURE__ */ createIcon('Stop', StopIcon)
export const VolumeHigh = /* @__PURE__ */ createIcon('VolumeHigh', VolumeHighIcon)
export const AudioWave = /* @__PURE__ */ createIcon('AudioWave', AudioWave01Icon)
export const ArchiveRestore = /* @__PURE__ */ createIcon('ArchiveRestore', ArchiveRestoreIcon)
export const ArrowShrink = /* @__PURE__ */ createIcon('ArrowShrink', ArrowShrink02Icon)
export const Clean = /* @__PURE__ */ createIcon('Clean', CleanIcon)
export const Cookie = /* @__PURE__ */ createIcon('Cookie', CookieIcon)
export const BrowserTab = /* @__PURE__ */ createIcon('BrowserTab', BrowserIcon)
export const PinOff = /* @__PURE__ */ createIcon('PinOff', PinOffIcon)

// The chat's work rows: one icon per kind of step (tools/tool-icon.tsx).
export const RowEdit = /* @__PURE__ */ createIcon('RowEdit', PencilEdit01Icon)
export const RowSearch = /* @__PURE__ */ createIcon('RowSearch', Search02Icon)
export const RowWeb = /* @__PURE__ */ createIcon('RowWeb', GlobalSearchIcon)
export const RowSubagent = /* @__PURE__ */ createIcon('RowSubagent', BotIcon)
export const RowTools = /* @__PURE__ */ createIcon('RowTools', ToolsIcon)
export const RowTodo = /* @__PURE__ */ createIcon('RowTodo', CheckListIcon)
export const Wifi = /* @__PURE__ */ createIcon('Wifi', Wifi01Icon)
export const WifiOff = /* @__PURE__ */ createIcon('WifiOff', WifiOff01Icon)

export interface ThinkingIconProps extends IconProps {
  /** While the model thinks: the icon pulses gently (thinking-icon.css). */
  active?: boolean
}

/**
 * The chat's thinking icon (Hugeicons Brain 03). It pulses while `active` (thinking-icon.css), and holds still while no
 * one can see it (lib/offscreenMotion.ts).
 */
export const ThinkingIcon = /* @__PURE__ */ forwardRef<SVGSVGElement, ThinkingIconProps>(function ThinkingIcon(
  { size = 16, stroke, strokeWidth, active = false, className = '', ...props },
  ref,
) {
  const pause = useOffscreenPause<SVGSVGElement>(active)
  const setRef = useCallback((element: SVGSVGElement | null) => {
    const forward = (value: SVGSVGElement | null) => {
      if (typeof ref === 'function') ref(value)
      else if (ref) ref.current = value
    }
    forward(element)
    const stop = pause(element)
    // A ref that returns a cleanup is not called again with null: the cleanup clears the forwarded ref itself.
    return () => {
      stop?.()
      forward(null)
    }
  }, [ref, pause])
  const width = strokeWidth === undefined ? (typeof stroke === 'number' ? stroke : 1.5) : Number(strokeWidth)
  const color = typeof stroke === 'string' ? stroke : 'currentColor'
  const shapes = Brain03Icon as unknown as Array<[string, Record<string, string>]>
  const draw = ([tag, { key, ...attrs }]: [string, Record<string, string>]) => {
    const shape = { ...attrs, stroke: color, strokeWidth: width }
    return tag === 'circle' ? <circle key={key} {...shape} /> : <path key={key} {...shape} />
  }
  return (
    <svg
      ref={setRef}
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden={props['aria-label'] ? undefined : true}
      data-icon-library="hugeicons"
      data-thinking={active ? 'active' : 'done'}
      className={`mousse-icon thinking-icon${active ? ' is-thinking' : ''} ${className}`.trim()}
      {...props}
    >
      {shapes.map(draw)}
    </svg>
  )
})
ThinkingIcon.displayName = 'ThinkingIcon'

export const IconBrain = Brain
export const IconThinking = ThinkingIcon
export const IconArrowBackUp = Undo2
export const IconArrowDown = ArrowDown
export const IconCheck = Check
export const IconChecklist = ClipboardList
export const IconChevronDown = ChevronDown
export const IconChevronLeft = ChevronLeft
export const IconChevronRight = ChevronRight
export const IconChevronUp = ChevronUp
export const IconChevronsDown = ChevronsDown
export const IconChevronsUp = ChevronsUp
export const IconCircleX = CircleX
export const IconCopy = Copy
export const IconEye = Eye
export const IconFileCode = FileCode
export const IconFileDescription = FileText
export const IconFilePlus = FilePlus
export const IconFileText = FileText
export const IconFileTypeJs = FileJs
export const IconFolderSearch = FolderSearch
export const IconGitBranch = GitBranch
export const IconGlobe = Globe
export const IconInfoCircle = Info
export const IconLogout = Logout
export const IconMessageCircleQuestion = MessageQuestion
export const IconMessagePlus = MessageSquarePlus
export const IconPhoto = Image
export const IconSearch = Search
export const IconSend = Send
export const IconSparkles = Sparkles
export const IconTerminal2 = Terminal
export const IconX = X
export const ArchiveArrowBackRegular = ArchiveRestore
export const ArchiveRegular = Archive
export const ArrowSyncRegular = RefreshCw
export const BroomRegular = Clean
export const CookiesRegular = Cookie
export const DeleteDismissRegular = Trash2
export const DeleteRegular = Trash2
export const EditRegular = Edit
export const PinOffRegular = PinOff
export const PinRegular = Pin
export const WindowDevToolsRegular = Code2
