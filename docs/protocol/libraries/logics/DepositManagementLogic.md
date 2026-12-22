# Solidity API

## DepositManagementLogic

### MAX_DEPOSIT_CURRENCIES

```solidity
uint256 MAX_DEPOSIT_CURRENCIES
```

### NotEnoughDeposit

```solidity
error NotEnoughDeposit(bytes32 ccy)
```

### ProtocolIsInsolvent

```solidity
error ProtocolIsInsolvent(bytes32 ccy)
```

### TooManyDepositCurrencies

```solidity
error TooManyDepositCurrencies()
```

### CalculatedFundVars

```solidity
struct CalculatedFundVars {
  uint256 plusDepositAmountInAdditionalFundsCcy;
  uint256 minusDepositAmountInAdditionalFundsCcy;
  uint256 workingLendOrdersAmount;
  uint256 collateralAmount;
  uint256 lentAmount;
  uint256 workingBorrowOrdersAmount;
  uint256 debtAmount;
  uint256 borrowedAmount;
}
```

### isCovered

```solidity
function isCovered(address _user, bytes32 _orderCcy) public view returns (bool isEnoughCollateral, bool isEnoughDepositInOrderCcy)
```

### getUsedCurrencies

```solidity
function getUsedCurrencies(address _user) public view returns (bytes32[])
```

### _hasInactiveBorrowOrders

```solidity
function _hasInactiveBorrowOrders(contract ILendingMarketController lendingMarketController, bytes32 ccy, address user) private view returns (bool)
```

### getDepositAmount

```solidity
function getDepositAmount(address _user, bytes32 _ccy) public view returns (uint256)
```

### getTotalCollateralAmount

```solidity
function getTotalCollateralAmount(address _user, bool _useConservativePrice) public view returns (uint256 totalCollateral, uint256 totalUsedCollateral, uint256 totalDeposit)
```

### getCollateralAmount

```solidity
function getCollateralAmount(address _user, bytes32 _ccy) public view returns (uint256 totalCollateral, uint256 totalUsedCollateral, uint256 totalDeposit)
```

### getCoverage

```solidity
function getCoverage(address _user, bool _useConservativePrice) external view returns (uint256 coverage)
```

### getTotalUnusedCollateralAmount

```solidity
function getTotalUnusedCollateralAmount(address _user) public view returns (uint256)
```

### getBorrowableAmount

```solidity
function getBorrowableAmount(address _user, bytes32 _ccy) external view returns (uint256)
```

### calculateCoverage

```solidity
function calculateCoverage(address _user, struct ILendingMarketController.AdditionalFunds _additionalFunds) public view returns (uint256 coverage, bool isInsufficientDepositAmount)
```

### _calculateCollateralUsage

```solidity
function _calculateCollateralUsage(uint256 _totalCollateral, uint256 _totalUsedCollateral) private pure returns (uint256)
```

### _calculateCollateral

```solidity
function _calculateCollateral(address _user, struct ILendingMarketController.AdditionalFunds _funds, bool _useConservativePrice) internal view returns (uint256 totalCollateral, uint256 totalUsedCollateral, uint256 totalDeposit, bool isInsufficientDepositAmount)
```

### getWithdrawableCollateral

```solidity
function getWithdrawableCollateral(address _user) public view returns (uint256)
```

### getWithdrawableCollateral

```solidity
function getWithdrawableCollateral(bytes32 _ccy, address _user) public view returns (uint256 withdrawableAmount)
```

### _calculateWithdrawableCollateral

```solidity
function _calculateWithdrawableCollateral(uint256 _totalCollateral, uint256 _totalUsedCollateral, uint256 _totalDeposit) private view returns (uint256)
```

### _isCoveredAfterWithdrawal

```solidity
function _isCoveredAfterWithdrawal(address _user, bytes32 _ccy, uint256 _withdrawalAmount, uint256 _totalCollateral, uint256 _totalUsedCollateral) private view returns (bool)
```

### _isEnoughCollateral

```solidity
function _isEnoughCollateral(uint256 _totalCollateral, uint256 _totalUsedCollateral) private view returns (bool)
```

### canDepositCurrency

```solidity
function canDepositCurrency(address _user, bytes32 _ccy) public view returns (bool)
```

### addDepositAmount

```solidity
function addDepositAmount(address _user, bytes32 _ccy, uint256 _amount) public
```

### removeDepositAmount

```solidity
function removeDepositAmount(address _user, bytes32 _ccy, uint256 _amount) public
```

### executeForcedReset

```solidity
function executeForcedReset(address _user, bytes32 _ccy) external returns (uint256 removedAmount)
```

### deposit

```solidity
function deposit(address _caller, bytes32 _ccy, uint256 _amount, address _onBehalfOf) public
```

### withdraw

```solidity
function withdraw(address _user, bytes32 _ccy, uint256 _amount) public returns (uint256 withdrawableAmount)
```

### getLiquidationAmount

```solidity
function getLiquidationAmount(address _user, bytes32 _liquidationCcy, uint256 _liquidationAmountMaximum) public view returns (uint256 liquidationAmount, uint256 protocolFee, uint256 liquidatorFee)
```

### calculateLiquidationFees

```solidity
function calculateLiquidationFees(uint256 _amount) public view returns (uint256 protocolFee, uint256 liquidatorFee)
```

### transferFrom

```solidity
function transferFrom(bytes32 _ccy, address _from, address _to, uint256 _amount) external returns (uint256 untransferredAmount)
```

### _getTotalInternalDepositAmountInBaseCurrency

```solidity
function _getTotalInternalDepositAmountInBaseCurrency(address _user) internal view returns (uint256 totalDepositAmount)
```

Gets the total of amount deposited in the user's collateral of all currencies
 in this contract by converting it to ETH.

| Name | Type | Description |
| ---- | ---- | ----------- |
| _user | address | Address of collateral user |

| Name | Type | Description |
| ---- | ---- | ----------- |
| totalDepositAmount | uint256 | The total deposited amount in the base currency |

