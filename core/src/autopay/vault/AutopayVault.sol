// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title AutopayVault
/// @notice A per-user vault for Autopay. The user's own wallet deploys it and is its immutable owner.
///         A separate, gas-only executor key (held by the user's locally run access layer) may ONLY call
///         `executeAutopay`, which moves ETH or an ERC-20 to an owner-allowlisted recipient within
///         owner-set hard limits (per-transaction cap, per-period cap, per-recipient cooldown, expiry).
///         Only the owner can configure, raise limits, add recipients, pause, revoke or withdraw.
///         No upgradeability, no delegatecall, no arbitrary external call.
contract AutopayVault is ReentrancyGuard {
    using SafeERC20 for IERC20;

    string public constant VERSION = "autopay-vault/1";
    /// @dev Token id used for the chain's native currency.
    address public constant NATIVE = address(0);
    /// @dev Upper bound on the per-recipient cooldown (keeps `lastPaid + minInterval` far from uint64 overflow).
    uint64 public constant MAX_MIN_INTERVAL = 3650 days;

    struct TokenLimit {
        address token;
        uint256 maxPerTx;
        uint256 periodLimit;
        uint64 periodDuration;
    }

    struct TokenState {
        bool enabled;
        uint256 maxPerTx;
        uint256 periodLimit;
        uint64 periodDuration;
        uint64 periodStart;
        uint256 spentInPeriod;
    }

    struct TokenView {
        address token;
        uint256 maxPerTx;
        uint256 periodLimit;
        uint64 periodDuration;
        uint64 periodStart;
        uint256 spentInPeriod;
        uint256 remainingInPeriod;
        uint256 balance;
    }

    /// @notice Everything an owner may change, applied in ONE transaction (one wallet prompt). Empty arrays and the
    ///         "unchanged" sentinels leave that part as it is.
    struct PolicyUpdate {
        TokenLimit[] setLimits;
        address[] disableTokens;
        address[] addRecipients;
        address[] removeRecipients;
        uint64 expiry; // 0 = unchanged
        bool changeMinInterval;
        uint64 minInterval;
        address executor; // address(0) = unchanged (use revoke() to remove it)
        uint8 active; // 0 = unchanged, 1 = activate, 2 = deactivate
    }

    struct PolicyView {
        address owner;
        address executor;
        bool active;
        uint64 expiry;
        uint64 minInterval;
        address[] recipients;
        TokenView[] tokens;
    }

    /// @dev Plain storage (set once in the constructor, no setter) so every vault has identical runtime code and the
    ///      access layer can recognise a genuine vault by its code hash.
    address public owner;
    address public executor;
    bool public active;
    uint64 public expiry;
    /// @notice Minimum seconds between two payments to the SAME recipient.
    uint64 public minInterval;

    mapping(address => bool) public allowedRecipient;
    mapping(address => uint64) public lastPaid;
    mapping(address => TokenState) internal _tokens;

    address[] internal _recipientList;
    mapping(address => uint256) internal _recipientIndex; // index + 1
    address[] internal _tokenList;
    mapping(address => uint256) internal _tokenIndex; // index + 1

    error NotOwner();
    error NotExecutor();
    error Inactive();
    error Expired();
    error RecipientNotAllowed(address to);
    error TokenNotEnabled(address token);
    error ZeroAmount();
    error ExceedsMaxPerTx(uint256 amount, uint256 maxPerTx);
    error PeriodLimitExceeded(uint256 amount, uint256 remaining);
    error CooldownActive(address to, uint64 readyAt);
    error InsufficientBalance(address token, uint256 amount, uint256 balance);
    error InvalidAddress();
    error InvalidLimits();
    error InvalidExpiry();
    error NativeTransferFailed();
    error UnexpectedValue();

    event Configured(address indexed owner, address indexed executor, uint64 expiry, uint64 minInterval);
    event ExecutorSet(address indexed executor);
    event ActiveSet(bool active);
    event ExpirySet(uint64 expiry);
    event MinIntervalSet(uint64 minInterval);
    event RecipientAdded(address indexed recipient);
    event RecipientRemoved(address indexed recipient);
    event TokenLimitsSet(address indexed token, uint256 maxPerTx, uint256 periodLimit, uint64 periodDuration);
    event TokenDisabled(address indexed token);
    event Deposited(address indexed token, address indexed from, uint256 amount);
    event Withdrawn(address indexed token, uint256 amount);
    event Executed(address indexed token, address indexed to, uint256 amount, bytes32 indexed ticketRef);
    event Revoked();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(
        address executor_,
        uint64 expiry_,
        uint64 minInterval_,
        address[] memory recipients_,
        TokenLimit[] memory limits_
    ) payable {
        owner = msg.sender;
        _setExecutor(executor_);
        if (executor_ == address(0)) revert InvalidAddress();
        _setExpiry(expiry_);
        _setMinInterval(minInterval_);
        for (uint256 i = 0; i < recipients_.length; i++) _addRecipient(recipients_[i]);
        for (uint256 i = 0; i < limits_.length; i++) _setTokenLimit(limits_[i]);
        active = true;
        emit Configured(msg.sender, executor_, expiry_, minInterval_);
        if (msg.value > 0) emit Deposited(NATIVE, msg.sender, msg.value);
    }

    // ---------------------------------------------------------------- executor

    /// @notice The only thing the executor can do: a bounded transfer to an allowlisted recipient.
    function executeAutopay(address token, address to, uint256 amount, bytes32 ticketRef) external nonReentrant {
        if (msg.sender != executor) revert NotExecutor();
        if (!active) revert Inactive();
        if (block.timestamp >= expiry) revert Expired();
        if (!allowedRecipient[to]) revert RecipientNotAllowed(to);
        if (amount == 0) revert ZeroAmount();

        TokenState storage t = _tokens[token];
        if (!t.enabled) revert TokenNotEnabled(token);
        if (amount > t.maxPerTx) revert ExceedsMaxPerTx(amount, t.maxPerTx);

        uint64 last = lastPaid[to];
        if (last != 0 && block.timestamp < uint256(last) + minInterval) {
            revert CooldownActive(to, last + minInterval);
        }

        if (block.timestamp >= uint256(t.periodStart) + t.periodDuration) {
            t.periodStart = uint64(block.timestamp);
            t.spentInPeriod = 0;
        }
        uint256 remaining = t.periodLimit - t.spentInPeriod;
        if (amount > remaining) revert PeriodLimitExceeded(amount, remaining);

        uint256 bal = _balanceOf(token);
        if (amount > bal) revert InsufficientBalance(token, amount, bal);

        t.spentInPeriod += amount;
        lastPaid[to] = uint64(block.timestamp);

        _send(token, to, amount);
        emit Executed(token, to, amount, ticketRef);
    }

    // ---------------------------------------------------------------- owner

    function deposit(address token, uint256 amount) external payable onlyOwner nonReentrant {
        if (token == NATIVE) {
            if (msg.value != amount) revert UnexpectedValue();
        } else {
            if (msg.value != 0) revert UnexpectedValue();
            IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        }
        emit Deposited(token, msg.sender, amount);
    }

    receive() external payable {
        emit Deposited(NATIVE, msg.sender, msg.value);
    }

    function withdraw(address token, uint256 amount) external onlyOwner nonReentrant {
        _send(token, owner, amount);
        emit Withdrawn(token, amount);
    }

    /// @notice Kill switch that cannot fail: deactivates and removes the executor.
    function revoke() public onlyOwner {
        _revoke();
    }

    /// @notice Revokes, then returns the full balance of each listed token (use address(0) for ETH) to the owner.
    ///         If a token transfer reverts, call `revoke()` alone and withdraw the others individually.
    function revokeAndWithdraw(address[] calldata tokens) external onlyOwner nonReentrant {
        _revoke();
        for (uint256 i = 0; i < tokens.length; i++) {
            uint256 bal = _balanceOf(tokens[i]);
            if (bal > 0) {
                _send(tokens[i], owner, bal);
                emit Withdrawn(tokens[i], bal);
            }
        }
    }

    /// @notice Applies a whole policy change at once; `msg.value` (if any) is deposited as ETH in the same transaction.
    function updatePolicy(PolicyUpdate calldata u) external payable onlyOwner nonReentrant {
        for (uint256 i = 0; i < u.removeRecipients.length; i++) _removeRecipient(u.removeRecipients[i]);
        for (uint256 i = 0; i < u.addRecipients.length; i++) _addRecipient(u.addRecipients[i]);
        for (uint256 i = 0; i < u.disableTokens.length; i++) _disableToken(u.disableTokens[i]);
        for (uint256 i = 0; i < u.setLimits.length; i++) _setTokenLimit(u.setLimits[i]);
        if (u.expiry != 0) _setExpiry(u.expiry);
        if (u.changeMinInterval) _setMinInterval(u.minInterval);
        if (u.executor != address(0)) _setExecutor(u.executor);
        if (u.active == 1 || u.active == 2) {
            active = u.active == 1;
            emit ActiveSet(active);
        } else if (u.active != 0) {
            revert InvalidLimits();
        }
        if (msg.value > 0) emit Deposited(NATIVE, msg.sender, msg.value);
    }

    function setExecutor(address executor_) external onlyOwner {
        _setExecutor(executor_);
    }

    function setActive(bool active_) external onlyOwner {
        active = active_;
        emit ActiveSet(active_);
    }

    function setExpiry(uint64 expiry_) external onlyOwner {
        _setExpiry(expiry_);
    }

    function setMinInterval(uint64 minInterval_) external onlyOwner {
        _setMinInterval(minInterval_);
    }

    function addRecipients(address[] calldata recipients_) external onlyOwner {
        for (uint256 i = 0; i < recipients_.length; i++) _addRecipient(recipients_[i]);
    }

    function removeRecipients(address[] calldata recipients_) external onlyOwner {
        for (uint256 i = 0; i < recipients_.length; i++) _removeRecipient(recipients_[i]);
    }

    function setTokenLimits(TokenLimit[] calldata limits_) external onlyOwner {
        for (uint256 i = 0; i < limits_.length; i++) _setTokenLimit(limits_[i]);
    }

    function disableToken(address token) external onlyOwner {
        _disableToken(token);
    }

    // ---------------------------------------------------------------- views

    function recipients() external view returns (address[] memory) {
        return _recipientList;
    }

    function tokens() external view returns (address[] memory) {
        return _tokenList;
    }

    function tokenState(address token) external view returns (TokenState memory) {
        return _tokens[token];
    }

    function remainingInPeriod(address token) public view returns (uint256) {
        TokenState storage t = _tokens[token];
        if (!t.enabled) return 0;
        if (block.timestamp >= uint256(t.periodStart) + t.periodDuration) return t.periodLimit;
        return t.periodLimit - t.spentInPeriod;
    }

    function readyAt(address to) external view returns (uint64) {
        uint64 last = lastPaid[to];
        return last == 0 ? 0 : last + minInterval;
    }

    /// @notice The whole hard policy in one call, for the access layer and UI to sync from.
    function policy() external view returns (PolicyView memory p) {
        p.owner = owner;
        p.executor = executor;
        p.active = active;
        p.expiry = expiry;
        p.minInterval = minInterval;
        p.recipients = _recipientList;
        p.tokens = new TokenView[](_tokenList.length);
        for (uint256 i = 0; i < _tokenList.length; i++) {
            address token = _tokenList[i];
            TokenState storage t = _tokens[token];
            p.tokens[i] = TokenView({
                token: token,
                maxPerTx: t.maxPerTx,
                periodLimit: t.periodLimit,
                periodDuration: t.periodDuration,
                periodStart: t.periodStart,
                spentInPeriod: t.spentInPeriod,
                remainingInPeriod: remainingInPeriod(token),
                balance: _balanceOf(token)
            });
        }
    }

    // ---------------------------------------------------------------- internal

    function _revoke() internal {
        active = false;
        executor = address(0);
        emit ExecutorSet(address(0));
        emit ActiveSet(false);
        emit Revoked();
    }

    function _setExecutor(address executor_) internal {
        if (executor_ == owner || executor_ == address(this) || allowedRecipient[executor_]) revert InvalidAddress();
        executor = executor_;
        emit ExecutorSet(executor_);
    }

    function _setExpiry(uint64 expiry_) internal {
        if (expiry_ <= block.timestamp) revert InvalidExpiry();
        expiry = expiry_;
        emit ExpirySet(expiry_);
    }

    function _disableToken(address token) internal {
        uint256 idx = _tokenIndex[token];
        if (idx == 0) return;
        delete _tokens[token];
        address last = _tokenList[_tokenList.length - 1];
        _tokenList[idx - 1] = last;
        _tokenIndex[last] = idx;
        _tokenList.pop();
        delete _tokenIndex[token];
        emit TokenDisabled(token);
    }

    function _setMinInterval(uint64 minInterval_) internal {
        if (minInterval_ > MAX_MIN_INTERVAL) revert InvalidLimits();
        minInterval = minInterval_;
        emit MinIntervalSet(minInterval_);
    }

    function _addRecipient(address r) internal {
        if (r == address(0) || r == address(this) || r == executor) revert InvalidAddress();
        if (_recipientIndex[r] != 0) return;
        allowedRecipient[r] = true;
        _recipientList.push(r);
        _recipientIndex[r] = _recipientList.length;
        emit RecipientAdded(r);
    }

    function _removeRecipient(address r) internal {
        uint256 idx = _recipientIndex[r];
        if (idx == 0) return;
        allowedRecipient[r] = false;
        address last = _recipientList[_recipientList.length - 1];
        _recipientList[idx - 1] = last;
        _recipientIndex[last] = idx;
        _recipientList.pop();
        delete _recipientIndex[r];
        emit RecipientRemoved(r);
    }

    function _setTokenLimit(TokenLimit memory l) internal {
        if (l.maxPerTx == 0 || l.periodDuration == 0 || l.maxPerTx > l.periodLimit) revert InvalidLimits();
        if (l.token != NATIVE && l.token.code.length == 0) revert InvalidAddress();
        TokenState storage t = _tokens[l.token];
        if (_tokenIndex[l.token] == 0) {
            _tokenList.push(l.token);
            _tokenIndex[l.token] = _tokenList.length;
        }
        // Spending already done in the current period still counts after a limit change. A new period length starts a
        // new window from now WITHOUT clearing what was spent (never looser than before).
        if (t.periodDuration != l.periodDuration) t.periodStart = uint64(block.timestamp);
        if (t.spentInPeriod > l.periodLimit) t.spentInPeriod = l.periodLimit;
        t.enabled = true;
        t.maxPerTx = l.maxPerTx;
        t.periodLimit = l.periodLimit;
        t.periodDuration = l.periodDuration;
        emit TokenLimitsSet(l.token, l.maxPerTx, l.periodLimit, l.periodDuration);
    }

    function _balanceOf(address token) internal view returns (uint256) {
        return token == NATIVE ? address(this).balance : IERC20(token).balanceOf(address(this));
    }

    function _send(address token, address to, uint256 amount) internal {
        if (token == NATIVE) {
            (bool ok, ) = to.call{value: amount}("");
            if (!ok) revert NativeTransferFailed();
        } else {
            IERC20(token).safeTransfer(to, amount);
        }
    }
}
