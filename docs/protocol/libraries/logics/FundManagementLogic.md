# Solidity API

## FundManagementLogic

### BASE_MIN_DEBT_UNIT_PRICE

```solidity
uint256 BASE_MIN_DEBT_UNIT_PRICE
```

### MAX_EXPOSURE_CURRENCIES

```solidity
uint256 MAX_EXPOSURE_CURRENCIES
```

### PriceMode

```solidity
enum PriceMode {
  Market,
  Reference,
  Conservative
}
```

### NotRedemptionPeriod

```solidity
error NotRedemptionPeriod()
```

### NotRepaymentPeriod

```solidity
error NotRepaymentPeriod()
```

### NoRedemptionAmount

```solidity
error NoRedemptionAmount()
```

### NoRepaymentAmount

```solidity
error NoRepaymentAmount()
```

### AlreadyRedeemed

```solidity
error AlreadyRedeemed()
```

### InsufficientCollateral

```solidity
error InsufficientCollateral()
```

### TooManyExposureCurrencies

```solidity
error TooManyExposureCurrencies()
```

### ProtocolIsInsolvent

```solidity
error ProtocolIsInsolvent()
```

### InvalidFutureValueMaturity

```solidity
error InvalidFutureValueMaturity(uint8 orderBookId, uint256 expectedMaturity, uint256 actualMaturity)
```

### CalculatedTotalFundInBaseCurrencyVars

```solidity
struct CalculatedTotalFundInBaseCurrencyVars {
  address user;
  struct ILendingMarketController.AdditionalFunds additionalFunds;
  uint256 liquidationThresholdRate;
  bool[] isCollateral;
  bytes32[] ccys;
}
```

### ActualFunds

```solidity
struct ActualFunds {
  int256 presentValue;
  uint256 claimableAmount;
  uint256 debtAmount;
  int256 futureValue;
  uint256 workingLendOrdersAmount;
  uint256 lentAmount;
  uint256 workingBorrowOrdersAmount;
  uint256 borrowedAmount;
  int256 genesisValue;
  int256 genesisValueInPV;
  int256 genesisValueInFV;
}
```

### CalculateActualFundsVars

```solidity
struct CalculateActualFundsVars {
  bool isTotal;
  bool isDefaultMarket;
  uint8 orderBookId;
  uint8 defaultOrderBookId;
  uint256[] maturities;
  int256 presentValueOfDefaultMarket;
  int256 futureValueOfDefaultMarket;
  contract ILendingMarket market;
  contract IFutureValueVault futureValueVault;
  uint256 minDebtUnitPrice;
  enum FundManagementLogic.PriceMode priceMode;
}
```

### PositionFunds

```solidity
struct PositionFunds {
  int256 genesisValue;
  int256 presentValue;
  int256 futureValue;
  uint256 workingBorrowOrdersAmount;
  uint256 workingLendOrdersAmount;
  uint256 borrowedAmount;
  uint256 lentAmount;
}
```

### OrderFilled

```solidity
event OrderFilled(address taker, bytes32 ccy, enum ProtocolTypes.Side side, uint256 maturity, uint256 amount, uint256 amountInFV, uint256 feeInFV)
```

### OrdersFilledInAsync

```solidity
event OrdersFilledInAsync(address taker, bytes32 ccy, enum ProtocolTypes.Side side, uint256 maturity, uint256 amount, uint256 amountInFV)
```

### OrderPartiallyFilled

```solidity
event OrderPartiallyFilled(uint48 orderId, address maker, bytes32 ccy, enum ProtocolTypes.Side side, uint256 maturity, uint256 amount, uint256 amountInFV)
```

### RedemptionExecuted

```solidity
event RedemptionExecuted(address user, bytes32 ccy, uint256 maturity, uint256 amount)
```

### RepaymentExecuted

```solidity
event RepaymentExecuted(address user, bytes32 ccy, uint256 maturity, uint256 amount)
```

### EmergencySettlementExecuted

```solidity
event EmergencySettlementExecuted(address user, uint256 amount)
```

### convertFutureValueToGenesisValue

```solidity
function convertFutureValueToGenesisValue(bytes32 _ccy, uint8 _orderBookId, uint256 _maturity, address _user) public returns (int256)
```

Converts the future value to the genesis value if there is balance in the past maturity.

| Name | Type | Description |
| ---- | ---- | ----------- |
| _ccy | bytes32 | Currency for pausing all lending markets |
| _orderBookId | uint8 |  |
| _maturity | uint256 |  |
| _user | address | User's address |

| Name | Type | Description |
| ---- | ---- | ----------- |
| [0] | int256 | Current future value amount after update |

### _updateFunds

```solidity
function _updateFunds(bytes32 _ccy, uint256 _maturity, address _user, enum ProtocolTypes.Side _side, uint256 _filledAmount, uint256 _filledAmountInFV, uint256 _feeInFV) private
```

### updateFundsForTaker

```solidity
function updateFundsForTaker(bytes32 _ccy, uint256 _maturity, address _user, enum ProtocolTypes.Side _side, uint256 _filledAmount, uint256 _filledAmountInFV, uint256 _feeInFV) public returns (bool updated)
```

### updateFundsForMaker

```solidity
function updateFundsForMaker(bytes32 _ccy, uint256 _maturity, enum ProtocolTypes.Side _side, struct PartiallyFilledOrder _partiallyFilledOrder) public
```

### registerCurrencyAndMaturity

```solidity
function registerCurrencyAndMaturity(bytes32 _ccy, uint256 _maturity, address _user) public returns (bool isNewCurrency)
```

### registerCurrency

```solidity
function registerCurrency(bytes32 _ccy, address _user) public returns (bool isNewCurrency)
```

### executeRedemption

```solidity
function executeRedemption(bytes32 _ccy, uint256 _maturity, address _user) external
```

### executeRepayment

```solidity
function executeRepayment(bytes32 _ccy, uint256 _maturity, address _user, uint256 _amount) public returns (uint256 repaymentAmount)
```

### executeEmergencySettlement

```solidity
function executeEmergencySettlement(address _user) external
```

### getActualFunds

```solidity
function getActualFunds(bytes32 _ccy, uint256 _maturity, address _user, uint256 _minDebtUnitPrice, bool _useConservativePrice) public view returns (struct FundManagementLogic.ActualFunds actualFunds)
```

### _getActualFunds

```solidity
function _getActualFunds(bytes32 _ccy, uint256 _maturity, address _user, uint256 _minDebtUnitPrice, enum FundManagementLogic.PriceMode _priceMode) private view returns (struct FundManagementLogic.ActualFunds actualFunds)
```

### getCurrentMinDebtUnitPrice

```solidity
function getCurrentMinDebtUnitPrice(uint256 _maturity, uint256 _minDebtUnitPrice) public view returns (uint256)
```

### getMinDebtUnitPriceAt

```solidity
function getMinDebtUnitPriceAt(uint256 _maturity, uint256 _minDebtUnitPrice, uint256 _referenceTimestamp) public pure returns (uint256)
```

### calculateFunds

```solidity
function calculateFunds(bytes32 _ccy, address _user, struct ILendingMarketController.AdditionalFunds _additionalFunds, uint256 _liquidationThresholdRate, bool _useConservativePrice) public view returns (struct ILendingMarketController.CalculatedFunds funds)
```

### calculateTotalFundsInBaseCurrency

```solidity
function calculateTotalFundsInBaseCurrency(address _user, struct ILendingMarketController.AdditionalFunds _additionalFunds, uint256 _liquidationThresholdRate, bool _useConservativePrice) external view returns (struct ILendingMarketController.CalculatedTotalFunds totalFunds)
```

### _ensureNonZeroLiability

```solidity
function _ensureNonZeroLiability(uint256 _amount, uint256 _amountInBaseCurrency) private pure returns (uint256)
```

### getUsedMaturities

```solidity
function getUsedMaturities(bytes32 _ccy, address _user) public view returns (uint256[] maturities)
```

### getGenesisValue

```solidity
function getGenesisValue(bytes32 _ccy, address _user) public view returns (int256 amount, int256 amountInPV, int256 amountInFV)
```

### getPosition

```solidity
function getPosition(bytes32 _ccy, uint256 _maturity, address _user) public view returns (int256 presentValue, int256 futureValue)
```

### cleanUpFunds

```solidity
function cleanUpFunds(bytes32 _ccy, address _user) public returns (uint256 totalActiveOrderCount)
```

### _cleanUpOrders

```solidity
function _cleanUpOrders(bytes32 _ccy, uint8 _orderBookId, address _user) internal returns (uint256 activeOrderCount)
```

### _getNetPositionFunds

```solidity
function _getNetPositionFunds(bytes32 _ccy, address _user, struct FundManagementLogic.CalculateActualFundsVars vars, uint8 currentOrderBookId, uint256 currentMaturity) internal view returns (struct FundManagementLogic.PositionFunds funds)
```

### _calculatePVFromFVForTotalFunds

```solidity
function _calculatePVFromFVForTotalFunds(bytes32 _ccy, struct FundManagementLogic.CalculateActualFundsVars vars, uint256 _fromMaturity, int256 _fromFutureValue) internal view returns (int256 presentValue)
```

### calculatePVFromFVAtReferencePrice

```solidity
function calculatePVFromFVAtReferencePrice(bytes32 _ccy, uint256 _maturity, int256 _futureValue) public view returns (int256 presentValue)
```

Converts FV to PV using the valuation reference for the given maturity.

_Uses the market unit price if the reference is unset, and par if both are unavailable._

### calculateFVFromPV

```solidity
function calculateFVFromPV(bytes32 _ccy, uint256 _maturity, int256 _presentValue, bool _useConservativePrice, bool _roundUp) public view returns (int256 futureValue)
```

| Name | Type | Description |
| ---- | ---- | ----------- |
| _ccy | bytes32 |  |
| _maturity | uint256 |  |
| _presentValue | int256 |  |
| _useConservativePrice | bool | Use the less favorable of the valuation and live prices. |
| _roundUp | bool | True to round the absolute value up, false to round it down. |

### calculateFVFromPV

```solidity
function calculateFVFromPV(bytes32 _ccy, uint256 _maturity, uint256 _presentValue, bool _useConservativePrice, bool _roundUp) public view returns (uint256 futureValue)
```

| Name | Type | Description |
| ---- | ---- | ----------- |
| _ccy | bytes32 |  |
| _maturity | uint256 |  |
| _presentValue | uint256 |  |
| _useConservativePrice | bool | Use the less favorable of the valuation and live prices. |
| _roundUp | bool | True to round up, false to round down. |

### _calculateFVFromPVWithRounding

```solidity
function _calculateFVFromPVWithRounding(bytes32 _ccy, uint256 _maturity, uint256 _presentValue, bool _useConservativePrice, bool _isLend, bool _roundUp) private view returns (uint256 futureValue)
```

### _convertToBaseCurrencyAtMarketTerminationPrice

```solidity
function _convertToBaseCurrencyAtMarketTerminationPrice(bytes32 _ccy, int256 _amount) internal view returns (int256)
```

### _convertFromBaseCurrencyAtMarketTerminationPrice

```solidity
function _convertFromBaseCurrencyAtMarketTerminationPrice(bytes32 _ccy, uint256 _amount) internal view returns (uint256)
```

### _resetFundsPerCurrency

```solidity
function _resetFundsPerCurrency(bytes32 _ccy, address _user) internal returns (int256 amount)
```

### _resetFundsPerMaturity

```solidity
function _resetFundsPerMaturity(bytes32 _ccy, uint256 _maturity, address _user, int256 _amount) internal returns (int256 totalRemovedAmount)
```

### getUnitPriceForValuation

```solidity
function getUnitPriceForValuation(contract ILendingMarket _market, bool _useConservativePrice, uint8 _orderBookId, bool _isLend) public view returns (uint256)
```

Selects the valuation reference, or the adverse price for a lending or borrowing position.

_Returns zero if neither price exists; callers retain their own unpriced-book fallback._

### _getUnitPrice

```solidity
function _getUnitPrice(contract ILendingMarket _market, enum FundManagementLogic.PriceMode _priceMode, uint8 _orderBookId, bool _isLend) private view returns (uint256)
```

### _getReferenceUnitPrice

```solidity
function _getReferenceUnitPrice(contract ILendingMarket _market, uint8 _orderBookId) private view returns (uint256 unitPrice)
```

### _calculatePVFromFV

```solidity
function _calculatePVFromFV(int256 _futureValue, uint256 _unitPrice) internal pure returns (int256)
```

### _calculatePVFromFVWithMinDebtUnitPrice

```solidity
function _calculatePVFromFVWithMinDebtUnitPrice(int256 _futureValue, uint256 _unitPrice, uint256 _minDebtUnitPrice) internal pure returns (int256)
```

_Calculates PV using the debt floor while preserving the zero-price convention.
A zero market unit price means that no price has been established and is valued at par.
The minimum debt unit price therefore applies only to a non-zero market unit price._

