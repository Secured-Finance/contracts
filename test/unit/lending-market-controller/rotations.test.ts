import { SignerWithAddress } from '@nomiclabs/hardhat-ethers/signers';
import { time } from '@openzeppelin/test-helpers';
import { expect } from 'chai';
import { MockContract } from 'ethereum-waffle';
import { BigNumber, Contract } from 'ethers';
import { ethers } from 'hardhat';
import moment from 'moment';

import { Side } from '../../../utils/constants';
import { getGenesisDate } from '../../../utils/dates';
import {
  CIRCUIT_BREAKER_LIMIT_RANGE,
  INITIAL_COMPOUND_FACTOR,
  MIN_DEBT_UNIT_PRICE,
  ORDER_FEE_RATE,
  PRICE_DIGIT,
} from '../../common/constants';
import {
  calculateAutoRolledBorrowingCompoundFactor,
  calculateAutoRolledLendingCompoundFactor,
  calculateFVFromFV,
} from '../../common/orders';
import { deployContracts } from './utils';

const BP = ethers.BigNumber.from(PRICE_DIGIT);

const convertUnitPrice = (
  unitPrice: BigNumber,
  sourceDuration: BigNumber,
  destinationDuration: BigNumber,
) => {
  const priceTimesDuration = unitPrice.mul(sourceDuration);
  return BP.mul(priceTimesDuration).div(
    BP.sub(unitPrice).mul(destinationDuration).add(priceTimesDuration),
  );
};

const convertToRollTime = (
  unitPrice: BigNumber,
  observedAt: number,
  maturity: BigNumber,
  rollTime: BigNumber,
) =>
  convertUnitPrice(unitPrice, maturity.sub(observedAt), maturity.sub(rollTime));

describe('LendingMarketController - Rotations', () => {
  let mockCurrencyController: MockContract;
  let mockTokenVault: MockContract;
  let mockReserveFund: MockContract;
  let mockERC20: MockContract;
  let lendingMarketControllerProxy: Contract;
  let genesisValueVaultProxy: Contract;

  let fundManagementLogic: Contract;
  let lendingMarketOperationLogic: Contract;

  let maturities: BigNumber[];
  let targetCurrency: string;
  let currencyIdx = 0;
  let genesisDate: number;

  let owner: SignerWithAddress;
  let alice: SignerWithAddress;
  let bob: SignerWithAddress;
  let carol: SignerWithAddress;
  let dave: SignerWithAddress;

  beforeEach(async () => {
    if (currencyIdx % 5 === 0) {
      await initialize();
    }

    targetCurrency = ethers.utils.formatBytes32String(`Test${currencyIdx}`);
    currencyIdx++;

    const { timestamp } = await ethers.provider.getBlock('latest');
    genesisDate = getGenesisDate(timestamp * 1000);
  });

  const initialize = async () => {
    [owner, alice, bob, carol, dave] = await ethers.getSigners();

    ({
      mockERC20,
      mockCurrencyController,
      mockTokenVault,
      mockReserveFund,
      lendingMarketControllerProxy,
      genesisValueVaultProxy,
      fundManagementLogic,
      lendingMarketOperationLogic,
    } = await deployContracts(owner));

    lendingMarketOperationLogic = lendingMarketOperationLogic.attach(
      lendingMarketControllerProxy.address,
    );
    fundManagementLogic = fundManagementLogic.attach(
      lendingMarketControllerProxy.address,
    );

    await mockCurrencyController.mock.currencyExists.returns(true);
    await mockCurrencyController.mock.getHaircut.returns(8000);
    await mockCurrencyController.mock[
      'convertFromBaseCurrency(bytes32,uint256)'
    ].returns('10');
    await mockTokenVault.mock.addDepositAmount.returns();
    await mockTokenVault.mock.removeDepositAmount.returns();
    await mockTokenVault.mock.depositFrom.returns();
    await mockTokenVault.mock.isCovered.returns(true, true);
    await mockTokenVault.mock.canDepositCurrency.returns(true);
    await mockTokenVault.mock.getTokenAddress.returns(mockERC20.address);
    await mockERC20.mock.decimals.returns(18);
  };

  const initializeCurrency = async (
    currency: string,
    openingDate = genesisDate,
  ) => {
    await lendingMarketControllerProxy.initializeLendingMarket(
      currency,
      genesisDate,
      INITIAL_COMPOUND_FACTOR,
      ORDER_FEE_RATE,
      CIRCUIT_BREAKER_LIMIT_RANGE,
      MIN_DEBT_UNIT_PRICE,
    );
    for (let i = 0; i < 5; i++) {
      await lendingMarketControllerProxy.createOrderBook(
        currency,
        openingDate,
        openingDate - 604800,
      );
    }

    maturities = await lendingMarketControllerProxy.getMaturities(currency);
  };

  const getGenesisValues = (accounts: (SignerWithAddress | MockContract)[]) =>
    Promise.all(
      accounts.map(async (account) => {
        const { amount } = await lendingMarketControllerProxy.getGenesisValue(
          targetCurrency,
          account.address,
        );
        return amount;
      }),
    );

  afterEach(async () => {
    await mockCurrencyController.mock.currencyExists.returns(true);
  });

  describe('General order books', async () => {
    beforeEach(async () => {
      await initializeCurrency(targetCurrency);
    });

    it('seeds only the priced books during an owner-authorized migration', async () => {
      const market = await lendingMarketControllerProxy
        .getLendingMarket(targetCurrency)
        .then((address) => ethers.getContractAt('LendingMarket', address));
      const [firstBook, secondBook] =
        await lendingMarketControllerProxy.getOrderBookIds(targetCurrency);
      for (const [signer, side] of [
        [alice, Side.LEND],
        [bob, Side.BORROW],
      ] as const) {
        await lendingMarketControllerProxy
          .connect(signer)
          .executeOrder(
            targetCurrency,
            maturities[0],
            side,
            '100000000000000000',
            '9600',
          );
      }
      const observedAt = await market.getLastOrderTimestamp(firstBook);

      await expect(
        lendingMarketControllerProxy.migrateValuationReferences(targetCurrency),
      ).to.be.revertedWith('Pausable: not paused');
      await lendingMarketControllerProxy.pauseLendingMarket(targetCurrency);

      await expect(
        lendingMarketControllerProxy
          .connect(alice)
          .migrateValuationReferences(targetCurrency),
      ).to.be.reverted;
      await lendingMarketControllerProxy.migrateValuationReferences(
        targetCurrency,
      );

      expect(await market.getValuationReference(firstBook)).to.deep.equal([
        BigNumber.from(9600),
        observedAt,
      ]);
      expect(await market.getRollPriceReference(firstBook)).to.deep.equal([
        BigNumber.from(0),
        0,
      ]);
      expect(await market.getValuationReference(secondBook)).to.deep.equal([
        BigNumber.from(0),
        0,
      ]);
      await expect(
        lendingMarketControllerProxy.migrateValuationReferences(targetCurrency),
      ).to.be.reverted;
    });

    it('skips matured books and uses the last matured book as the next roll cutoff', async () => {
      const market = await lendingMarketControllerProxy
        .getLendingMarket(targetCurrency)
        .then((address) => ethers.getContractAt('LendingMarket', address));
      const [, , activeBook] =
        await lendingMarketControllerProxy.getOrderBookIds(targetCurrency);

      const fillActiveBook = async (price: number) => {
        await lendingMarketControllerProxy
          .connect(alice)
          .executeOrder(
            targetCurrency,
            maturities[2],
            Side.LEND,
            '100000000000000000',
            price,
          );
        await lendingMarketControllerProxy
          .connect(bob)
          .executeOrder(
            targetCurrency,
            maturities[2],
            Side.BORROW,
            '100000000000000000',
            price,
          );
      };

      // The first observation is after one maturity and before the next.
      await time.increaseTo(maturities[1].sub(3600).toString());
      await fillActiveBook(9600);
      const observedAt = await market.getLastOrderTimestamp(activeBook);

      await lendingMarketControllerProxy.pauseLendingMarket(targetCurrency);
      await time.increaseTo(maturities[1].toString());
      await lendingMarketControllerProxy.migrateValuationReferences(
        targetCurrency,
      );

      expect(
        await lendingMarketControllerProxy.getMaturities(targetCurrency),
      ).to.deep.equal(maturities);
      expect(await market.getRollPriceReference(activeBook)).to.deep.equal([
        BigNumber.from(9600),
        observedAt,
      ]);

      await lendingMarketControllerProxy.unpauseLendingMarket(targetCurrency);
      await time.increaseTo(maturities[1].add(3600).toString());
      await fillActiveBook(9700);
      await ethers.provider.send('evm_mine', []);
      expect(
        (await market.getValuationReference(activeBook)).unitPrice,
      ).to.equal(9650);
      expect(await market.getRollPriceReference(activeBook)).to.deep.equal([
        BigNumber.from(9600),
        observedAt,
      ]);
    });

    it('Rotate markets multiple times under condition without lending position', async () => {
      await lendingMarketControllerProxy
        .connect(alice)
        .executeOrder(
          targetCurrency,
          maturities[0],
          Side.LEND,
          '100000000000000000',
          '9400',
        );
      await lendingMarketControllerProxy
        .connect(bob)
        .executeOrder(
          targetCurrency,
          maturities[0],
          Side.BORROW,
          '100000000000000000',
          '9540',
        );

      await lendingMarketControllerProxy
        .connect(alice)
        .executeOrder(
          targetCurrency,
          maturities[1],
          Side.LEND,
          '100000000000000000',
          '9800',
        );
      await lendingMarketControllerProxy
        .connect(bob)
        .executeOrder(
          targetCurrency,
          maturities[1],
          Side.BORROW,
          '100000000000000000',
          '9800',
        );

      await time.increaseTo(maturities[0].toString());
      await expect(
        lendingMarketControllerProxy.rotateOrderBooks(targetCurrency),
      ).to.emit(lendingMarketOperationLogic, 'OrderBooksRotated');

      await time.increaseTo(maturities[1].toString());

      await lendingMarketControllerProxy
        .connect(alice)
        .executeOrder(
          targetCurrency,
          maturities[2],
          Side.LEND,
          '100000000000000000',
          '9900',
        );
      await lendingMarketControllerProxy
        .connect(bob)
        .executeOrder(
          targetCurrency,
          maturities[2],
          Side.BORROW,
          '100000000000000000',
          '9900',
        );

      await expect(
        lendingMarketControllerProxy.rotateOrderBooks(targetCurrency),
      ).to.emit(lendingMarketOperationLogic, 'OrderBooksRotated');

      const logs = await Promise.all([
        genesisValueVaultProxy.getAutoRollLog(targetCurrency, maturities[0]),
        genesisValueVaultProxy.getAutoRollLog(targetCurrency, maturities[1]),
        genesisValueVaultProxy.getAutoRollLog(targetCurrency, maturities[2]),
      ]);

      expect(logs[0].prev).to.equal('0');
      expect(logs[0].next).to.equal(maturities[1]);
      expect(logs[0].lendingCompoundFactor).to.equal(INITIAL_COMPOUND_FACTOR);
      expect(logs[0].borrowingCompoundFactor).to.equal(INITIAL_COMPOUND_FACTOR);

      expect(logs[1].prev).to.equal(maturities[0]);
      expect(logs[1].next).to.equal(maturities[2]);
      expect(logs[1].lendingCompoundFactor).to.equal(
        calculateAutoRolledLendingCompoundFactor(
          logs[0].lendingCompoundFactor,
          maturities[1].sub(maturities[0]),
          logs[1].unitPrice,
        ),
      );
      expect(logs[1].borrowingCompoundFactor).to.equal(
        calculateAutoRolledBorrowingCompoundFactor(
          logs[0].borrowingCompoundFactor,
          maturities[1].sub(maturities[0]),
          logs[1].unitPrice,
        ),
      );

      expect(logs[2].prev).to.equal(maturities[1]);
      expect(logs[2].next).to.equal('0');
      expect(logs[2].lendingCompoundFactor).to.equal(
        calculateAutoRolledLendingCompoundFactor(
          logs[1].lendingCompoundFactor,
          maturities[2].sub(maturities[1]),
          logs[2].unitPrice,
        ),
      );
      expect(logs[2].borrowingCompoundFactor).to.equal(
        calculateAutoRolledBorrowingCompoundFactor(
          logs[1].borrowingCompoundFactor,
          maturities[2].sub(maturities[1]),
          logs[2].unitPrice,
        ),
      );
    });

    it('Rotate markets multiple times under condition where users have lending positions that are offset after the auto-rolls every time', async () => {
      const accounts = [alice, bob];
      const unitPrices = ['9500', '9000', '8500', '8200'];
      let orderAmount = BigNumber.from('100000000000000000');

      for (let i = 0; i < 4; i++) {
        await expect(
          lendingMarketControllerProxy
            .connect(alice)
            .executeOrder(
              targetCurrency,
              maturities[i],
              i % 2 === 0 ? Side.LEND : Side.BORROW,
              orderAmount,
              unitPrices[i],
            ),
        ).to.not.emit(fundManagementLogic, 'OrderFilled');

        await expect(
          lendingMarketControllerProxy
            .connect(bob)
            .executeOrder(
              targetCurrency,
              maturities[i],
              i % 2 === 0 ? Side.BORROW : Side.LEND,
              orderAmount,
              unitPrices[i],
            ),
        ).to.emit(fundManagementLogic, 'OrderFilled');

        // Increase the next opposite position enough to offset the previous one.
        orderAmount = orderAmount.mul(130).div(100);
      }

      const gvLog = {};
      let lastAliceGV: BigNumber | undefined;
      let lastBobGV: BigNumber | undefined;

      for (let i = 0; i < 4; i++) {
        await lendingMarketControllerProxy
          .connect(carol)
          .executeOrder(
            targetCurrency,
            maturities[1],
            Side.LEND,
            '100000000000000000',
            '9000',
          );
        await lendingMarketControllerProxy
          .connect(carol)
          .executeOrder(
            targetCurrency,
            maturities[1],
            Side.BORROW,
            '100000000000000000',
            '9000',
          );

        await time.increaseTo(maturities[0].toString());
        await lendingMarketControllerProxy.rotateOrderBooks(targetCurrency);

        maturities = await lendingMarketControllerProxy.getMaturities(
          targetCurrency,
        );

        const genesisValues = await getGenesisValues(accounts);
        gvLog[`GenesisValue(${maturities[1]})`] = {
          Alice: genesisValues[0].toString(),
          Bob: genesisValues[1].toString(),
        };

        if (lastAliceGV && lastBobGV) {
          // Check if the lending positions are offset.
          expect(genesisValues[0].add(lastAliceGV).abs()).lt(
            genesisValues[0].sub(lastAliceGV).abs(),
          );
          expect(genesisValues[1].add(lastBobGV).abs()).lt(
            genesisValues[1].sub(lastBobGV).abs(),
          );
        }

        lastAliceGV = genesisValues[0];
        lastBobGV = genesisValues[1];
      }

      console.table(gvLog);

      const { amount: reserveFundGVBefore } =
        await lendingMarketControllerProxy.getGenesisValue(
          targetCurrency,
          mockReserveFund.address,
        );

      await lendingMarketControllerProxy.cleanUpFunds(
        targetCurrency,
        alice.address,
      );

      const { amount: reserveFundGVAfter } =
        await lendingMarketControllerProxy.getGenesisValue(
          targetCurrency,
          mockReserveFund.address,
        );

      // Check if the auto-roll fee is collected.
      expect(reserveFundGVBefore).lt(reserveFundGVAfter);

      await lendingMarketControllerProxy.cleanUpFunds(
        targetCurrency,
        bob.address,
      );
      const genesisValuesAfter = await getGenesisValues(accounts);

      // These values may differ by 3 (number of fee payments) depending on the residual amount calculation logic of the genesis value.
      expect(lastAliceGV?.sub(genesisValuesAfter[0]).abs()).lte(3);
      expect(lastBobGV?.sub(genesisValuesAfter[1]).abs()).lte(3);

      await lendingMarketControllerProxy.cleanUpFunds(
        targetCurrency,
        carol.address,
      );

      const totalLendingSupply =
        await genesisValueVaultProxy.getTotalLendingSupply(targetCurrency);
      const totalBorrowingSupply =
        await genesisValueVaultProxy.getTotalBorrowingSupply(targetCurrency);

      expect(totalLendingSupply).to.equal(totalBorrowingSupply);
    });

    it('Rotate markets using the unit price average(only one order) during the observation period', async () => {
      await lendingMarketControllerProxy
        .connect(alice)
        .executeOrder(
          targetCurrency,
          maturities[0],
          Side.LEND,
          '100000000000000000',
          '9500',
        );
      await lendingMarketControllerProxy
        .connect(bob)
        .executeOrder(
          targetCurrency,
          maturities[0],
          Side.BORROW,
          '100000000000000000',
          '9500',
        );

      // Move to 6 hours (21600 sec) before maturity.
      await time.increaseTo(maturities[0].sub('21600').toString());

      await lendingMarketControllerProxy
        .connect(alice)
        .executeOrder(
          targetCurrency,
          maturities[1],
          Side.LEND,
          '100000000000000000',
          '9500',
        );
      await lendingMarketControllerProxy
        .connect(bob)
        .executeOrder(
          targetCurrency,
          maturities[1],
          Side.BORROW,
          '100000000000000000',
          '9500',
        );

      await time.increaseTo(maturities[0].toString());

      await expect(
        lendingMarketControllerProxy.rotateOrderBooks(targetCurrency),
      ).to.emit(lendingMarketOperationLogic, 'OrderBooksRotated');

      const autoRollLog = await genesisValueVaultProxy.getAutoRollLog(
        targetCurrency,
        maturities[1],
      );

      expect(autoRollLog.prev).to.equal(maturities[0]);
      expect(autoRollLog.unitPrice).to.equal('9500');
    });

    it('bounds the observation-period average at the scheduled cutoff even if rotation is delayed', async () => {
      await lendingMarketControllerProxy
        .connect(alice)
        .executeOrder(
          targetCurrency,
          maturities[0],
          Side.LEND,
          '100000000000000000',
          '9500',
        );
      await lendingMarketControllerProxy
        .connect(bob)
        .executeOrder(
          targetCurrency,
          maturities[0],
          Side.BORROW,
          '100000000000000000',
          '9500',
        );

      // Move to 6 hours (21600 sec) before maturity.
      await time.increaseTo(maturities[0].sub('21600').toString());

      await lendingMarketControllerProxy
        .connect(carol)
        .executeOrder(
          targetCurrency,
          maturities[1],
          Side.LEND,
          '100000000000000000',
          '9500',
        );
      await lendingMarketControllerProxy
        .connect(dave)
        .executeOrder(
          targetCurrency,
          maturities[1],
          Side.BORROW,
          '100000000000000000',
          '9500',
        );

      await lendingMarketControllerProxy
        .connect(carol)
        .executeOrder(
          targetCurrency,
          maturities[1],
          Side.LEND,
          '50000000000000000',
          '10000',
        );
      await lendingMarketControllerProxy
        .connect(dave)
        .executeOrder(
          targetCurrency,
          maturities[1],
          Side.BORROW,
          '50000000000000000',
          '10000',
        );

      await time.increaseTo(maturities[0].toString());

      const market = await lendingMarketControllerProxy
        .getLendingMarket(targetCurrency)
        .then((address) => ethers.getContractAt('LendingMarket', address));
      const destinationOrderBookId =
        await lendingMarketControllerProxy.getOrderBookId(
          targetCurrency,
          maturities[1],
        );
      const cutoffReference = await market.getRollPriceReference(
        destinationOrderBookId,
      );
      const referenceAtRoll = convertToRollTime(
        cutoffReference.unitPrice,
        cutoffReference.observedAt,
        maturities[1],
        maturities[0],
      );
      const expectedRollPrice = referenceAtRoll.add(100);
      expect(expectedRollPrice).to.be.lt(9661);

      const fillAfterCutoff = async () => {
        for (const [signer, side] of [
          [carol, Side.LEND],
          [dave, Side.BORROW],
        ] as const) {
          await lendingMarketControllerProxy
            .connect(signer)
            .executeOrder(
              targetCurrency,
              maturities[1],
              side,
              '100000000000000000',
              '9800',
            );
        }
      };
      await fillAfterCutoff();
      await fillAfterCutoff();
      expect(
        (await market.getValuationReference(destinationOrderBookId)).observedAt,
      ).to.be.gt(maturities[0]);
      expect(
        await market.getRollPriceReference(destinationOrderBookId),
      ).to.deep.equal(cutoffReference);

      const [aliceFVBefore, bobFVBefore] = await Promise.all(
        [alice, bob].map(async ({ address }) =>
          lendingMarketControllerProxy
            .getPosition(targetCurrency, maturities[0], address)
            .then(({ futureValue }) => futureValue),
        ),
      );

      await expect(
        lendingMarketControllerProxy.rotateOrderBooks(targetCurrency),
      ).to.emit(lendingMarketOperationLogic, 'OrderBooksRotated');

      const autoRollLogBefore = await genesisValueVaultProxy.getAutoRollLog(
        targetCurrency,
        maturities[0],
      );
      const autoRollLogAfter = await genesisValueVaultProxy.getAutoRollLog(
        targetCurrency,
        maturities[1],
      );

      expect(autoRollLogAfter.prev).to.equal(maturities[0]);
      expect(autoRollLogAfter.unitPrice).to.equal(expectedRollPrice);

      const [aliceFVAfter, bobFVAfter] = await Promise.all(
        [alice, bob].map(async ({ address }) =>
          lendingMarketControllerProxy
            .getPosition(targetCurrency, maturities[1], address)
            .then(({ futureValue }) => futureValue),
        ),
      );
      const gvDecimals = await genesisValueVaultProxy.decimals(targetCurrency);

      expect(aliceFVAfter).to.equal(
        calculateFVFromFV(
          aliceFVBefore,
          autoRollLogBefore.lendingCompoundFactor,
          calculateAutoRolledLendingCompoundFactor(
            autoRollLogBefore.lendingCompoundFactor,
            maturities[1].sub(maturities[0]),
            expectedRollPrice.toNumber(),
          ),
          gvDecimals,
        ),
      );

      expect(bobFVAfter).to.equal(
        calculateFVFromFV(
          bobFVBefore,
          autoRollLogBefore.borrowingCompoundFactor,
          calculateAutoRolledBorrowingCompoundFactor(
            autoRollLogBefore.borrowingCompoundFactor,
            maturities[1].sub(maturities[0]),
            expectedRollPrice.toNumber(),
          ),
          gvDecimals,
        ),
      );
    });

    it('Rotate markets using the estimated auto-roll price', async () => {
      const calculateUnitPrice = async (
        currentUnitPrice: number,
        maturity: BigNumber,
        destinationTimestamp: BigNumber,
      ) => {
        const { timestamp } = await ethers.provider.getBlock('latest');
        const currentDuration = maturity.sub(timestamp);
        const destinationDuration = maturity.sub(destinationTimestamp);

        return BigNumber.from(currentUnitPrice)
          .mul(currentDuration)
          .mul(BP)
          .div(
            BigNumber.from(BP)
              .sub(currentUnitPrice)
              .mul(destinationDuration)
              .add(currentDuration.mul(currentUnitPrice)),
          );
      };

      const estimatedUnitPrice = await calculateUnitPrice(
        9500,
        maturities[1],
        maturities[0],
      );

      await lendingMarketControllerProxy
        .connect(alice)
        .executeOrder(
          targetCurrency,
          maturities[1],
          Side.LEND,
          '100000000000000000',
          '9500',
        );
      await lendingMarketControllerProxy
        .connect(bob)
        .executeOrder(
          targetCurrency,
          maturities[1],
          Side.BORROW,
          '100000000000000000',
          '9500',
        );

      await time.increaseTo(maturities[0].toString());

      await expect(
        lendingMarketControllerProxy.rotateOrderBooks(targetCurrency),
      ).to.emit(lendingMarketOperationLogic, 'OrderBooksRotated');

      const autoRollLog = await genesisValueVaultProxy.getAutoRollLog(
        targetCurrency,
        maturities[1],
      );

      expect(autoRollLog.prev).to.equal(maturities[0]);
      expect(autoRollLog.unitPrice.sub(estimatedUnitPrice.abs())).to.lte(1);
    });

    it('bounds the first roll fallback using the book reference', async () => {
      await time.increaseTo(maturities[0].sub(12 * 3600).toString());

      for (const price of [9600, 9800]) {
        for (const [signer, side] of [
          [alice, Side.LEND],
          [bob, Side.BORROW],
        ] as const) {
          await lendingMarketControllerProxy
            .connect(signer)
            .executeOrder(
              targetCurrency,
              maturities[1],
              side,
              '100000000000000000',
              price,
            );
        }
      }

      const market = await lendingMarketControllerProxy
        .getLendingMarket(targetCurrency)
        .then((address) => ethers.getContractAt('LendingMarket', address));
      const orderBookId = await lendingMarketControllerProxy.getOrderBookId(
        targetCurrency,
        maturities[1],
      );
      const { unitPrices, timestamp } = await market.getBlockUnitPriceHistory(
        orderBookId,
      );
      expect(unitPrices[0]).to.equal(9800);

      await time.increaseTo(maturities[0].toString());

      const reference = await market.getRollPriceReference(orderBookId);
      const referenceAtRoll = convertToRollTime(
        reference.unitPrice,
        reference.observedAt,
        maturities[1],
        maturities[0],
      );
      const expectedCandidate = convertToRollTime(
        unitPrices[0],
        timestamp,
        maturities[1],
        maturities[0],
      );
      const maximumRollPrice = referenceAtRoll.add(100);
      expect(expectedCandidate).to.be.gt(maximumRollPrice);

      await lendingMarketControllerProxy.rotateOrderBooks(targetCurrency);
      const { unitPrice } = await genesisValueVaultProxy.getAutoRollLog(
        targetCurrency,
        maturities[1],
      );
      expect(unitPrice).to.equal(maximumRollPrice);
    });

    for (const [blockPrice, adjustment] of [
      [9400, -100],
      [9800, 100],
    ]) {
      it(`bounds the fallback block price ${blockPrice} using the previous roll price`, async () => {
        await time.increaseTo(maturities[0].sub(6 * 3600).toString());

        for (const [signer, side] of [
          [alice, Side.LEND],
          [bob, Side.BORROW],
        ] as const) {
          await lendingMarketControllerProxy
            .connect(signer)
            .executeOrder(
              targetCurrency,
              maturities[1],
              side,
              '100000000000000000',
              9600,
            );
        }

        await time.increaseTo(maturities[0].toString());
        await lendingMarketControllerProxy.rotateOrderBooks(targetCurrency);

        const previousRoll = await genesisValueVaultProxy.getAutoRollLog(
          targetCurrency,
          maturities[1],
        );
        const referenceAtRoll = convertUnitPrice(
          previousRoll.unitPrice,
          maturities[1].sub(previousRoll.prev),
          maturities[2].sub(maturities[1]),
        );
        const expectedRollPrice = referenceAtRoll.add(adjustment);

        await time.increaseTo(maturities[1].sub(12 * 3600).toString());

        for (const [signer, side] of [
          [alice, Side.LEND],
          [bob, Side.BORROW],
        ] as const) {
          await lendingMarketControllerProxy
            .connect(signer)
            .executeOrder(
              targetCurrency,
              maturities[2],
              side,
              '100000000000000000',
              blockPrice,
            );
        }

        const market = await lendingMarketControllerProxy
          .getLendingMarket(targetCurrency)
          .then((address) => ethers.getContractAt('LendingMarket', address));
        const orderBookId = await lendingMarketControllerProxy.getOrderBookId(
          targetCurrency,
          maturities[2],
        );
        const { unitPrices, timestamp } = await market.getBlockUnitPriceHistory(
          orderBookId,
        );
        expect(unitPrices[0]).to.equal(blockPrice);
        const fallbackCandidate = convertToRollTime(
          unitPrices[0],
          timestamp,
          maturities[2],
          maturities[1],
        );
        if (adjustment < 0) {
          expect(fallbackCandidate).to.be.lt(expectedRollPrice);
        } else {
          expect(fallbackCandidate).to.be.gt(expectedRollPrice);
        }

        await time.increaseTo(maturities[1].toString());
        await lendingMarketControllerProxy.rotateOrderBooks(targetCurrency);

        const { unitPrice } = await genesisValueVaultProxy.getAutoRollLog(
          targetCurrency,
          maturities[2],
        );
        expect(unitPrice).to.equal(expectedRollPrice);
      });
    }

    it('reuses the previous roll price when the last fill is too old', async () => {
      // Move to 6 hours (21600 sec) before maturity.
      await time.increaseTo(maturities[0].sub('21600').toString());

      await lendingMarketControllerProxy
        .connect(alice)
        .executeOrder(
          targetCurrency,
          maturities[1],
          Side.LEND,
          '100000000000000000',
          '9600',
        );
      await lendingMarketControllerProxy
        .connect(bob)
        .executeOrder(
          targetCurrency,
          maturities[1],
          Side.BORROW,
          '100000000000000000',
          '9600',
        );

      await lendingMarketControllerProxy
        .connect(alice)
        .executeOrder(
          targetCurrency,
          maturities[2],
          Side.LEND,
          '100000000000000000',
          '9520',
        );
      await lendingMarketControllerProxy
        .connect(bob)
        .executeOrder(
          targetCurrency,
          maturities[2],
          Side.BORROW,
          '100000000000000000',
          '9520',
        );

      await time.increaseTo(maturities[0].toString());

      await lendingMarketControllerProxy.rotateOrderBooks(targetCurrency);

      await time.increaseTo(maturities[1].toString());

      const market = await lendingMarketControllerProxy
        .getLendingMarket(targetCurrency)
        .then((address) => ethers.getContractAt('LendingMarket', address));
      const destinationOrderBookId =
        await lendingMarketControllerProxy.getOrderBookId(
          targetCurrency,
          maturities[2],
        );
      const reference = await market.getRollPriceReference(
        destinationOrderBookId,
      );
      const minimumRollPrice = convertToRollTime(
        reference.unitPrice,
        reference.observedAt,
        maturities[2],
        maturities[1],
      ).sub(100);
      const previousRoll = await genesisValueVaultProxy.getAutoRollLog(
        targetCurrency,
        maturities[1],
      );
      expect(minimumRollPrice).to.be.gt(previousRoll.unitPrice);

      await expect(
        lendingMarketControllerProxy.rotateOrderBooks(targetCurrency),
      ).to.emit(lendingMarketOperationLogic, 'OrderBooksRotated');

      const autoRollLog = await genesisValueVaultProxy.getAutoRollLog(
        targetCurrency,
        maturities[2],
      );

      expect(autoRollLog.prev).to.equal(maturities[1]);
      expect(autoRollLog.unitPrice).to.equal(previousRoll.unitPrice);
    });

    it('Rotate markets using the past auto-roll price as no orders are filled', async () => {
      // Move to 6 hours (21600 sec) before maturity.
      await time.increaseTo(maturities[0].sub('21600').toString());

      await lendingMarketControllerProxy
        .connect(alice)
        .executeOrder(
          targetCurrency,
          maturities[1],
          Side.LEND,
          '100000000000000000',
          '9600',
        );
      await lendingMarketControllerProxy
        .connect(bob)
        .executeOrder(
          targetCurrency,
          maturities[1],
          Side.BORROW,
          '100000000000000000',
          '9600',
        );

      await time.increaseTo(maturities[0].toString());

      await lendingMarketControllerProxy.rotateOrderBooks(targetCurrency);

      await time.increaseTo(maturities[1].toString());

      const lendingMarket = await lendingMarketControllerProxy
        .getLendingMarket(targetCurrency)
        .then((address) => ethers.getContractAt('LendingMarket', address));
      const destinationOrderBookId =
        await lendingMarketControllerProxy.getOrderBookId(
          targetCurrency,
          maturities[2],
        );

      expect(
        await lendingMarket.getLiveUnitPrice(destinationOrderBookId),
      ).to.equal(0);

      const tx = await lendingMarketControllerProxy.rotateOrderBooks(
        targetCurrency,
      );
      await expect(tx).to.emit(
        lendingMarketOperationLogic,
        'OrderBooksRotated',
      );
      const { timestamp: rotationTimestamp } = await ethers.provider.getBlock(
        (
          await tx.wait()
        ).blockNumber,
      );

      const autoRollLog = await genesisValueVaultProxy.getAutoRollLog(
        targetCurrency,
        maturities[2],
      );

      expect(autoRollLog.prev).to.equal(maturities[1]);
      expect(autoRollLog.unitPrice).to.equal('9600');
      expect(
        await lendingMarket.getLiveUnitPrice(destinationOrderBookId),
      ).to.equal(autoRollLog.unitPrice);
      const reference = await lendingMarket.getValuationReference(
        destinationOrderBookId,
      );
      expect(reference.unitPrice).to.equal(autoRollLog.unitPrice);
      expect(reference.observedAt).to.equal(maturities[1]);
      expect(rotationTimestamp).to.be.gt(reference.observedAt);
      expect(
        (await lendingMarket.getBlockUnitPriceHistory(destinationOrderBookId))
          .timestamp,
      ).to.equal(rotationTimestamp);
    });

    it('Rotate markets including one market that has orders adjusted by with the residual amount.', async () => {
      await lendingMarketControllerProxy
        .connect(alice)
        .executeOrder(
          targetCurrency,
          maturities[0],
          Side.LEND,
          '1111111111',
          '9500',
        );
      await lendingMarketControllerProxy
        .connect(alice)
        .executeOrder(
          targetCurrency,
          maturities[0],
          Side.LEND,
          '1111111111',
          '9500',
        );
      await lendingMarketControllerProxy
        .connect(alice)
        .executeOrder(
          targetCurrency,
          maturities[0],
          Side.LEND,
          '1111111111',
          '9500',
        );
      await lendingMarketControllerProxy
        .connect(bob)
        .executeOrder(
          targetCurrency,
          maturities[0],
          Side.BORROW,
          '3333333333',
          '9500',
        );

      // Move to 6 hours (21600 sec) before maturity.
      await time.increaseTo(maturities[0].sub('21600').toString());

      await lendingMarketControllerProxy
        .connect(owner)
        .executeOrder(
          targetCurrency,
          maturities[1],
          Side.LEND,
          '100000000000000000',
          '9998',
        );
      await lendingMarketControllerProxy
        .connect(owner)
        .executeOrder(
          targetCurrency,
          maturities[1],
          Side.BORROW,
          '100000000000000000',
          '9998',
        );

      await time.increaseTo(maturities[0].toString());

      await lendingMarketControllerProxy.rotateOrderBooks(targetCurrency);

      await lendingMarketControllerProxy.cleanUpFunds(
        targetCurrency,
        alice.address,
      );
      await lendingMarketControllerProxy.cleanUpFunds(
        targetCurrency,
        bob.address,
      );

      const [aliceGV, bobGV, reserveFundGV] = await getGenesisValues([
        alice,
        bob,
        mockReserveFund,
      ]);

      expect(aliceGV.add(bobGV).add(reserveFundGV)).to.equal(0);
    });

    it('Fail to rotate order books due to no currency', async () => {
      await mockCurrencyController.mock.currencyExists.returns(false);

      await expect(
        lendingMarketControllerProxy.rotateOrderBooks(targetCurrency),
      ).revertedWith('InvalidCurrency');
    });
  });

  describe('Pre-open order books', async () => {
    let openingDate: number;

    beforeEach(async () => {
      const { timestamp } = await ethers.provider.getBlock('latest');
      openingDate = moment(timestamp * 1000)
        .add(2, 'h')
        .unix();

      await initializeCurrency(targetCurrency, openingDate);
    });

    it('Rejects rotation when Itayose is due but has not started', async () => {
      await time.increaseTo(openingDate);

      await expect(
        lendingMarketControllerProxy.rotateOrderBooks(targetCurrency),
      ).to.be.reverted;
    });

    it('Rejects rotation while an Itayose process is in progress', async () => {
      await lendingMarketControllerProxy
        .connect(alice)
        .executePreOrder(
          targetCurrency,
          maturities[0],
          Side.BORROW,
          '100000000000000',
          9500,
        );
      await lendingMarketControllerProxy
        .connect(bob)
        .executePreOrder(
          targetCurrency,
          maturities[0],
          Side.LEND,
          '100000000000000',
          9500,
        );
      await time.increaseTo(openingDate);
      await lendingMarketControllerProxy.executeItayoseStep(
        targetCurrency,
        maturities[0],
      );

      const status = await lendingMarketControllerProxy.getItayoseProcessStatus(
        targetCurrency,
        maturities[0],
      );
      expect(status.isInProgress).to.equal(true);

      await expect(
        lendingMarketControllerProxy.rotateOrderBooks(targetCurrency),
      ).to.be.reverted;
    });

    it('Rotate markets including one market that has pre-orders adjusted by with the residual amount.', async () => {
      await lendingMarketControllerProxy
        .connect(alice)
        .executePreOrder(
          targetCurrency,
          maturities[0],
          Side.LEND,
          '1111111111',
          '9500',
        );
      await lendingMarketControllerProxy
        .connect(alice)
        .executePreOrder(
          targetCurrency,
          maturities[0],
          Side.LEND,
          '1111111111',
          '9500',
        );
      await lendingMarketControllerProxy
        .connect(alice)
        .executePreOrder(
          targetCurrency,
          maturities[0],
          Side.LEND,
          '1111111111',
          '9500',
        );
      await lendingMarketControllerProxy
        .connect(bob)
        .executePreOrder(
          targetCurrency,
          maturities[0],
          Side.BORROW,
          '3333333333',
          '9500',
        );

      await time.increaseTo(openingDate);

      await lendingMarketControllerProxy.executeItayoseCall(
        targetCurrency,
        maturities[0],
      );

      await lendingMarketControllerProxy.executeItayoseCall(
        targetCurrency,
        maturities[1],
      );

      // Move to 6 hours (21600 sec) before maturity.
      await time.increaseTo(maturities[0].sub('21600').toString());

      await lendingMarketControllerProxy
        .connect(owner)
        .executeOrder(
          targetCurrency,
          maturities[1],
          Side.LEND,
          '100000000000000000',
          '9998',
        );
      await lendingMarketControllerProxy
        .connect(owner)
        .executeOrder(
          targetCurrency,
          maturities[1],
          Side.BORROW,
          '100000000000000000',
          '9998',
        );

      await time.increaseTo(maturities[0].toString());

      await lendingMarketControllerProxy.rotateOrderBooks(targetCurrency);

      await lendingMarketControllerProxy.cleanUpFunds(
        targetCurrency,
        alice.address,
      );
      await lendingMarketControllerProxy.cleanUpFunds(
        targetCurrency,
        bob.address,
      );

      const [aliceGV, bobGV, reserveFundGV] = await getGenesisValues([
        alice,
        bob,
        mockReserveFund,
      ]);

      expect(aliceGV.add(bobGV).add(reserveFundGV)).to.equal(0);
    });

    it('Rotate markets including one market that has pre-orders partially filled and  adjusted by with the residual amount.', async () => {
      await lendingMarketControllerProxy
        .connect(alice)
        .executePreOrder(
          targetCurrency,
          maturities[0],
          Side.LEND,
          '1111111111',
          '9500',
        );
      await lendingMarketControllerProxy
        .connect(alice)
        .executePreOrder(
          targetCurrency,
          maturities[0],
          Side.LEND,
          '1111111111',
          '9500',
        );
      await lendingMarketControllerProxy
        .connect(alice)
        .executePreOrder(
          targetCurrency,
          maturities[0],
          Side.LEND,
          '2000000000',
          '9500',
        );
      await lendingMarketControllerProxy
        .connect(bob)
        .executePreOrder(
          targetCurrency,
          maturities[0],
          Side.BORROW,
          '3333333333',
          '9500',
        );

      await time.increaseTo(openingDate);

      await lendingMarketControllerProxy.executeItayoseCall(
        targetCurrency,
        maturities[0],
      );

      await lendingMarketControllerProxy.executeItayoseCall(
        targetCurrency,
        maturities[1],
      );

      // Move to 6 hours (21600 sec) before maturity.
      await time.increaseTo(maturities[0].sub('21600').toString());

      await lendingMarketControllerProxy
        .connect(owner)
        .executeOrder(
          targetCurrency,
          maturities[1],
          Side.LEND,
          '100000000000000000',
          '9998',
        );
      await lendingMarketControllerProxy
        .connect(owner)
        .executeOrder(
          targetCurrency,
          maturities[1],
          Side.BORROW,
          '100000000000000000',
          '9998',
        );

      await time.increaseTo(maturities[0].toString());

      await lendingMarketControllerProxy.rotateOrderBooks(targetCurrency);

      await lendingMarketControllerProxy.cleanUpFunds(
        targetCurrency,
        alice.address,
      );
      await lendingMarketControllerProxy.cleanUpFunds(
        targetCurrency,
        bob.address,
      );

      const [aliceGV, bobGV, reserveFundGV] = await getGenesisValues([
        alice,
        bob,
        mockReserveFund,
      ]);

      expect(aliceGV.add(bobGV).add(reserveFundGV)).to.equal(0);
    });
  });
});
